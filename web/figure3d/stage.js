// The stage: one robot on black, turning on its vertical axis, a slight elevation, a faint glow on the floor.
// render(t, state) draws frame t from scratch: the turn is a function of t, the robot's state comes in whole.
//
// The frame is drawn into a multisampled target; a quarter-size copy of its light, blurred twice, is added back as
// the glow the film's figure has, through the film's highlight shoulder so white stays #EDEBE6 and gold stays gold.
import {
  Color,
  HalfFloatType,
  LinearSRGBColorSpace,
  Mesh,
  NoToneMapping,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  Vector2,
  WebGLRenderTarget,
  WebGLRenderer,
} from 'three';
import {GROUND, floorMaterial} from './look.js';
import {createRobot} from './robot.js';

export const TURN_SECONDS = 24;
// calm: a slower turn, so it never draws the eye
export const CALM_TURN_SECONDS = 32;
// the three-quarter view that shows the lamp side and the chest window
export const HERO_ANGLE = -35 * (Math.PI / 180);
const ELEVATION = 7;
const FOV = 26;

const QUAD_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

// a quarter-size copy: four bilinear taps cover a 4 x 4 block; the ground is taken off so only light glows
const DOWN_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
uniform vec3 uGround;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb
    + texture2D(tSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  gl_FragColor = vec4(max(c * 0.25 - uGround, 0.0), 1.0);
}`;

// a nine-tap gaussian in five bilinear samples
const BLUR_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uDir;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(tSrc, vUv).rgb * 0.2270270270;
  c += (texture2D(tSrc, vUv + uDir * 1.3846153846).rgb + texture2D(tSrc, vUv - uDir * 1.3846153846).rgb) * 0.3162162162;
  c += (texture2D(tSrc, vUv + uDir * 3.2307692308).rgb + texture2D(tSrc, vUv - uDir * 3.2307692308).rgb) * 0.0702702703;
  gl_FragColor = vec4(c, 1.0);
}`;

// the film's highlight shoulder (figure/body.js): light past the knee is compressed toward a ceiling along its own
// hue, white stopping at 0.93 (#EDEBE6's red) and gold at 0.905
const COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D tMain;
uniform sampler2D tGlow;
uniform float uGlow;
varying vec2 vUv;
vec3 shoulder(vec3 c) {
  c = max(c, 0.0);
  float m = max(max(c.r, c.g), c.b);
  const float knee = 0.7;
  float warm = clamp((c.r - c.b) / max(c.r, 1e-4) / 0.3, 0.0, 1.0);
  float top = mix(0.93, 0.905, warm);
  if (m <= knee) return c;
  float k = top - knee;
  return c * ((knee + k * (1.0 - exp(-(m - knee) / k))) / m);
}
void main() {
  vec3 c = texture2D(tMain, vUv).rgb + uGlow * texture2D(tGlow, vUv).rgb;
  // half a code value of dither, so the glow's faint edge never bands
  float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  gl_FragColor = vec4(shoulder(c) + n / 255.0, 1.0);
}`;

// a deferred build's slices: about this many milliseconds of work, then the page has its turn
const SLICE_MS = 5;

export function createStage({canvas, seed = null, preserve = false, antialias = true, glow = 0.4, reflection = 0.2, calm = false, ghost = 0, deferBuild = false, onPart = null} = {}) {
  const renderer = new WebGLRenderer({canvas, antialias: false, alpha: false, preserveDrawingBuffer: preserve, powerPreference: 'high-performance'});
  renderer.outputColorSpace = LinearSRGBColorSpace;
  renderer.toneMapping = NoToneMapping;
  renderer.setClearColor(new Color().setRGB(GROUND.x, GROUND.y, GROUND.z, LinearSRGBColorSpace), 1);
  renderer.autoClear = false;
  let reflect = reflection;
  let quiet = calm;
  let ghostLevel = ghost;
  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV, 1, 0.1, 60);
  const robot = createRobot({seed, defer: deferBuild});
  scene.add(robot.root);
  const floor = new Mesh(new PlaneGeometry(2.4, 2.4), floorMaterial(robot.uniforms));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = 0.001;
  floor.renderOrder = 1;
  floor.frustumCulled = false;
  scene.add(floor);

  // antialiasing is the frame target's multisampling (the canvas itself draws one quad)
  const main = new WebGLRenderTarget(1, 1, {samples: antialias ? 4 : 0});
  const half = {type: HalfFloatType};
  const ga = new WebGLRenderTarget(1, 1, half);
  const gb = new WebGLRenderTarget(1, 1, half);
  const quad = new Mesh(new PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  const quadScene = new Scene();
  quadScene.add(quad);
  const quadCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const down = new ShaderMaterial({vertexShader: QUAD_VERT, fragmentShader: DOWN_FRAG, uniforms: {tSrc: {value: main.texture}, uTexel: {value: new Vector2()}, uGround: {value: GROUND}}, depthTest: false, depthWrite: false});
  const blur = new ShaderMaterial({vertexShader: QUAD_VERT, fragmentShader: BLUR_FRAG, uniforms: {tSrc: {value: null}, uDir: {value: new Vector2()}}, depthTest: false, depthWrite: false});
  const composite = new ShaderMaterial({vertexShader: QUAD_VERT, fragmentShader: COMPOSITE_FRAG, uniforms: {tMain: {value: main.texture}, tGlow: {value: ga.texture}, uGlow: {value: glow}}, depthTest: false, depthWrite: false});
  const pass = (material, target) => {
    quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(quadScene, quadCam);
  };
  quad.renderOrder = 0;

  // The deferred build: idle slices of about SLICE_MS, each part shown as it is done. Before the first frame every
  // program is compiled through compileAsync (parallel where the browser can), so compiling never blocks the page.
  // ready resolves true when the robot is whole, false when the stage is disposed first.
  let drawable = !deferBuild;
  let cancelled = false;
  let finishBuild = null;
  let idleHandle = 0;
  const ric = typeof requestIdleCallback === 'function' ? requestIdleCallback : null;
  const idle = () => new Promise((r) => (ric ? ric(() => r(), {timeout: 100}) : setTimeout(r, 0)));
  // each set of programs compiled with the target it will draw into bound, since three keys a program on its
  // target's colour space: compiled against the canvas, the frame target's programs would compile again at first use
  async function compileAll() {
    renderer.setRenderTarget(main);
    await renderer.compileAsync(scene, camera);
    for (const [m, target] of [
      [down, ga],
      [blur, gb],
      [composite, null],
    ]) {
      quad.material = m;
      renderer.setRenderTarget(target);
      await renderer.compileAsync(quadScene, quadCam);
    }
    // the frame targets, allocated one per idle slice rather than all inside the first frame
    for (const t of [main, ga, gb]) {
      await idle();
      if (cancelled) return;
      renderer.initRenderTarget(t);
    }
  }
  // A part's first draw uploads its buffers and sets up its state, a few milliseconds per part: done for each new part
  // in an idle slice of its own, drawn alone on a spare layer into the frame target, before it is shown.
  const WARM = 31;
  function warm(name) {
    const p = robot.parts[name];
    p.group.traverse((o) => o.layers.enable(WARM));
    camera.layers.set(WARM);
    p.group.visible = true;
    renderer.setRenderTarget(main);
    renderer.render(scene, camera);
    p.group.visible = false;
    camera.layers.set(0);
    p.group.traverse((o) => o.layers.disable(WARM));
    p.shown = true;
  }
  const ready = !deferBuild
    ? Promise.resolve(true)
    : new Promise((resolve) => {
        finishBuild = resolve;
        const queue = [];
        let compiled = false;
        let compiling = null;
        let waiting = false;
        const next = () => {
          idleHandle = ric ? ric(slice, {timeout: 100}) : setTimeout(slice, 0);
        };
        function slice(deadline) {
          if (cancelled) return;
          if (compiled && queue.length) {
            warm(queue.shift());
            drawable = true;
            onPart?.();
          } else if (!robot.complete) {
            const room = deadline && typeof deadline.timeRemaining === 'function' && !deadline.didTimeout ? deadline.timeRemaining() : SLICE_MS;
            const r = robot.buildFor(Math.max(1, Math.min(SLICE_MS, room)));
            queue.push(...r.added);
            if (r.added.length && !compiling)
              compiling = compileAll().then(() => {
                compiled = true;
                if (waiting && !cancelled) next();
              });
          }
          if (robot.complete && compiled && !queue.length) {
            onPart?.();
            resolve(true);
            return;
          }
          // the build is done but the programs are still compiling: the compile resumes the slices
          waiting = !compiled && (robot.complete || queue.length > 0);
          if (!waiting) next();
        }
        next();
      });

  // framing: the robot's full height and the floor glow under it, whatever the canvas's shape
  // a deferred robot has no geometry yet: its top comes from its recipe, so it is framed as the default build is
  let frame = {target: 0.98, height: Math.max(2.25, 2 * ((deferBuild ? robot.bounds.top : robot.stats.top) + 0.1 - 0.98)), width: 1.0, elevation: ELEVATION, fov: FOV};
  function aim(aspect) {
    const half = Math.tan((frame.fov * Math.PI) / 360);
    const dist = Math.max(frame.height / 2 / half, frame.width / 2 / (half * aspect));
    const el = (frame.elevation * Math.PI) / 180;
    camera.fov = frame.fov;
    camera.aspect = aspect;
    camera.position.set(0, frame.target + Math.sin(el) * dist, Math.cos(el) * dist);
    camera.lookAt(0, frame.target, 0);
    camera.updateProjectionMatrix();
    robot.uniforms.uRefDepth.value = dist;
  }

  let size = [1, 1];
  function resize(width, height, pixelRatio = 1) {
    renderer.setPixelRatio(pixelRatio);
    renderer.setSize(width, height, false);
    const w = Math.max(1, Math.round(width * pixelRatio));
    const h = Math.max(1, Math.round(height * pixelRatio));
    size = [w, h];
    main.setSize(w, h);
    ga.setSize(Math.max(1, Math.round(w / 4)), Math.max(1, Math.round(h / 4)));
    gb.setSize(Math.max(1, Math.round(w / 4)), Math.max(1, Math.round(h / 4)));
    robot.uniforms.uViewport.value.set(w, h);
    robot.uniforms.uPx.value = pixelRatio;
    aim(width / height);
  }

  function render(t, state = {}) {
    if (!drawable) return;
    robot.root.rotation.y = state.angle ?? HERO_ANGLE - (2 * Math.PI * t) / (quiet ? CALM_TURN_SECONDS : TURN_SECONDS);
    const posed = quiet && state.calm == null ? {...state, calm: true} : {...state};
    if (posed.ghost == null) posed.ghost = ghostLevel;
    robot.pose(posed);
    robot.uniforms.uMask.value = state.mask ? 1 : 0;
    floor.visible = !state.mask;
    renderer.setRenderTarget(main);
    renderer.clear();
    // the reflection first: the robot mirrored under the floor, faint and fading with depth; then the robot over it
    if (reflect > 0 && !state.mask) {
      floor.visible = false;
      robot.root.scale.y = -1;
      robot.uniforms.uReflect.value = reflect;
      renderer.render(scene, camera);
      robot.root.scale.y = 1;
      robot.uniforms.uReflect.value = 0;
      floor.visible = true;
      renderer.clearDepth();
    }
    renderer.render(scene, camera);
    const g = state.mask ? 0 : composite.uniforms.uGlow.value;
    if (g > 0) {
      const [w, h] = size;
      down.uniforms.uTexel.value.set(1 / w, 1 / h);
      pass(down, ga);
      const qx = 4 / w;
      const qy = 4 / h;
      for (const spread of [1, 2.2]) {
        blur.uniforms.tSrc.value = ga.texture;
        blur.uniforms.uDir.value.set(qx * spread, 0);
        pass(blur, gb);
        blur.uniforms.tSrc.value = gb.texture;
        blur.uniforms.uDir.value.set(0, qy * spread);
        pass(blur, ga);
      }
    }
    // the ghost layer after the glow is taken: silhouettes of parts not yet arrived, over the frame, never glowing
    if (posed.ghost > 0 && !state.mask) {
      renderer.setRenderTarget(main);
      floor.visible = false;
      if (robot.ghostLayer(true)) renderer.render(scene, camera);
      robot.ghostLayer(false);
      floor.visible = true;
    }
    const saved = composite.uniforms.uGlow.value;
    composite.uniforms.uGlow.value = g;
    pass(composite, null);
    composite.uniforms.uGlow.value = saved;
  }

  return {
    renderer,
    scene,
    camera,
    robot,
    resize,
    render,
    /** Resolves true when the robot is whole (at once without deferBuild), false if the stage is disposed first. */
    ready,
    /** False until a deferred build has a part to draw and its programs are compiled. */
    get drawable() {
      return drawable;
    },
    // framing overrides for stills: {target, height, width, elevation (degrees), fov (degrees)}
    setFrame(f) {
      frame = {...frame, ...f};
      aim(camera.aspect);
    },
    /** Calm: the light at 60%, parts that ease in and settle, a slower turn (state.calm overrides it per frame). */
    setCalm(v) {
      quiet = Boolean(v);
    },
    get calm() {
      return quiet;
    },
    /** The ghost level for parts not yet arrived (0 turns it off; state.ghost overrides it per frame). */
    setGhost(v) {
      ghostLevel = Math.min(1, Math.max(0, v));
    },
    /** The reflection's strength under the floor (0 turns it off). */
    setReflection(v) {
      reflect = v;
    },
    /** The glow's strength (0 turns it off). */
    setGlow(v) {
      composite.uniforms.uGlow.value = v;
    },
    dispose() {
      if (!cancelled && finishBuild) finishBuild(false);
      cancelled = true;
      if (idleHandle) (ric ? cancelIdleCallback : clearTimeout)(idleHandle);
      scene.traverse((o) => {
        o.geometry?.dispose();
        o.material?.dispose();
      });
      for (const m of [down, blur, composite]) m.dispose();
      quad.geometry.dispose();
      for (const r of [main, ga, gb]) r.dispose();
      renderer.dispose();
      // give the context back now rather than at garbage collection, so pages that come and go never pile them up
      renderer.forceContextLoss();
    },
  };
}
