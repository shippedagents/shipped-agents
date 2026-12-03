// The robot as a background element: one ES module, three.js its only dependency.
//
//   import {mountRobot, supported} from './robot-e.js';
//   const robot = mountRobot(canvas, {seed: '9f3c51e0a2b74d18c6e09b5f7a31d2c4'});   // null without WebGL 2
//   robot.set({build: 0.4});           // or per part: robot.set({head: 1, armL: 1}); robot.set({paid: 1})
//   robot.dispose();                   // destroy() is the same
//
// mountRobot sizes the canvas's drawing buffer from its CSS box (it never writes a style), turns the robot, eases each
// part toward the state it is given, pauses while the canvas is off screen or the tab hidden, and under
// prefers-reduced-motion holds the three-quarter view still and fades parts in where they sit.
//
// Options (all optional):
//   seed           32 hex digits; null builds the design's centre
//   state          the first state: build, paid, any part by name, light
//   detail         'auto' (default), 'high' or 'low': under 560 css px on the short side 'auto' draws at no more than
//                  1.5x, with 35% of the dust, 61% of the network and no floor reflection
//   maxPixelRatio  a cap on the pixel ratio (default 2, 1.5 on the low tier)
//   calm           default true: the light at 60%, each part in over 600 ms with a small settle, the core lit over
//                  1.8 s, one turn in 32 s easing in from rest. false: full light, 1.6 s arrivals, one turn in 24 s
//   light          0..1, default 1: the whole robot's light, on top of calm's
//   still          render one frame (at `angle`, default the three-quarter view) and stop: no animation loop; set()
//                  or pose() renders the new state once
//   angle          radians, for still
//   ghost          0..1, default 0: the whole figure from the first frame, every part not yet arrived drawn seated by
//                  its silhouette at ghost times the light; parts arrive in place over 600 ms with a small settle
//   deferBuild     default false: size the canvas and create the stage at once, then build the robot a part at a
//                  time in idle slices of a few milliseconds; each part shows as it is ready and the turn starts with
//                  the first; pose() and set() made meanwhile are kept; dispose() stops the build
//   onReady        called once the robot is whole (the controller's ready promise resolves true then, or false if it
//                  is disposed first)
// createStage and createRobot are the same pieces without the loop: stage.render(t, state) is a pure function.
import {ORDER, partScalar} from './robot.js';
import {HERO_ANGLE, createStage} from './stage.js';

export {createRobot, genome, ORDER, partScalar} from './robot.js';
export {CALM_TURN_SECONDS, createStage, HERO_ANGLE, TURN_SECONDS} from './stage.js';
export {parseSeed} from './rng.js';

const ARRIVE = 1.6;
const PAY = 1.2;
const CALM_ARRIVE = 0.6;
const CALM_PAY = 1.8;
const TURN_EASE = 1.5;

let support;
/** Whether this browser has WebGL 2: answered once, without creating a renderer and without logging. */
export function supported() {
  if (support !== undefined) return support;
  support = false;
  if (typeof document === 'undefined' || typeof WebGL2RenderingContext === 'undefined') return support;
  // some browsers throw here under a policy instead of returning null; either way the answer is no
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (gl) {
      support = true;
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    support = false;
  }
  return support;
}

export function mountRobot(canvas, {seed = null, state = {}, detail = 'auto', maxPixelRatio, calm = true, light = 1, still = false, angle = HERO_ANGLE, ghost = 0, deferBuild = false, onReady = null} = {}) {
  if (!supported()) return null;
  const stage = createStage({canvas, seed, calm, deferBuild, onPart: () => schedule()});
  const reduce = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  let target = {light, ghost, ...state};
  const shown = Object.fromEntries(ORDER.map((k) => [k, partScalar(target, k)]));
  let paid = target.paid ?? 0;
  let t = 0;
  let last = 0;
  let running = 0;
  let raf = 0;
  let onScreen = true;
  let gone = false;

  let sized = '';
  // true when the drawing buffer changed
  function size() {
    const w = canvas.clientWidth || canvas.width;
    const h = canvas.clientHeight || canvas.height;
    if (!w || !h) return false;
    const low = detail === 'low' || (detail === 'auto' && Math.min(w, h) < 560);
    const cap = maxPixelRatio ?? (low ? 1.5 : 2);
    const ratio = Math.min(globalThis.devicePixelRatio || 1, cap);
    if (sized === `${w} ${h} ${ratio}`) return false;
    sized = `${w} ${h} ${ratio}`;
    stage.resize(w, h, ratio);
    stage.robot.setDetail(low ? 0.35 : 1);
    // the reflection is a second pass over every part: a small canvas does without it
    stage.setReflection(low ? 0 : 0.2);
    return true;
  }

  // still: the target state exactly, at a fixed angle, one frame
  function drawStill() {
    if (gone) return;
    const s = {...target, angle, travel: 1};
    for (const k of ORDER) s[k] = partScalar(target, k);
    stage.render(0, s);
  }

  const toward = (from, to, step) => (from < to ? Math.min(to, from + step) : Math.max(to, from - step));

  function frame(now) {
    raf = 0;
    // nothing to draw yet (a deferred build): the turn waits for the first part, which schedules the next frame
    if (!stage.drawable) {
      last = 0;
      return;
    }
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
    last = now;
    const held = Boolean(reduce?.matches);
    // the turn eases in from rest, so it never starts with a jump
    running += dt;
    if (!held) t += dt * Math.min(1, running / TURN_EASE) ** 2;
    let moving = false;
    for (const k of ORDER) {
      const to = partScalar(target, k);
      shown[k] = toward(shown[k], to, dt / (held ? 0.5 : stage.calm || target.ghost > 0 ? CALM_ARRIVE : ARRIVE));
      if (shown[k] !== to) moving = true;
    }
    paid = toward(paid, target.paid ?? 0, dt / (held ? 0.4 : stage.calm ? CALM_PAY : PAY));
    stage.render(t, {...shown, paid, light: target.light, ghost: target.ghost, travel: held ? 0 : 1, angle: held ? HERO_ANGLE : undefined});
    // a held view with nothing arriving needs no more frames until the state changes
    if (!held || moving || paid !== (target.paid ?? 0)) schedule();
  }

  function schedule() {
    if (gone) return;
    if (still) return drawStill();
    if (!raf && onScreen && !document.hidden) raf = requestAnimationFrame(frame);
  }

  const resizer = new ResizeObserver(() => {
    if (!size()) return;
    last = 0;
    schedule();
  });
  resizer.observe(canvas);
  const watcher = still
    ? null
    : new IntersectionObserver(([e]) => {
        onScreen = e.isIntersecting;
        last = 0;
        schedule();
      });
  watcher?.observe(canvas);
  const onVisibility = () => {
    last = 0;
    schedule();
  };
  if (!still) {
    document.addEventListener('visibilitychange', onVisibility);
    reduce?.addEventListener?.('change', onVisibility);
  }
  size();
  schedule();
  const ready = stage.ready.then((whole) => {
    if (whole && !gone) onReady?.();
    return whole;
  });

  function dispose() {
    if (gone) return;
    gone = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    resizer.disconnect();
    watcher?.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    reduce?.removeEventListener?.('change', onVisibility);
    stage.dispose();
  }

  return {
    stage,
    robot: stage.robot,
    /** Resolves true once the robot is whole (at once without deferBuild), false if disposed first. */
    ready,
    /** Merge into the target state: build, paid, light, ghost, or any part by name (torso, head, armL, armR, ...). */
    set(next) {
      target = {...target, ...next};
      schedule();
    },
    /** The same as set(); with still, renders the new state once. */
    pose(next) {
      target = {...target, ...next};
      schedule();
    },
    /** Calm on or off (see above). */
    setCalm(v) {
      stage.setCalm(v);
      schedule();
    },
    /** Draw time t with an explicit state, outside the loop (stills, captures). */
    render(time, s) {
      stage.render(time, s);
    },
    /** Releases everything: the loop, observers, listeners, GPU resources and the WebGL context itself. */
    dispose,
    destroy: dispose,
  };
}
