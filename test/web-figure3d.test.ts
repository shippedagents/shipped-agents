import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { DESK, fillJob, heading, openStep, SECOND_WALLET } from "./web-flows.ts";
import { until } from "./desk-world.ts";
import { launch, MISSING, webWorld, type WebWorld } from "./web-world.ts";

/**
 * The turning figure beside the build sheet: fetched only once the page is idle, checked by its hash, never in the
 * accessibility tree, held still under reduced motion, and a page whole without it.
 */
const browser = await launch();
let world: WebWorld;

before(async () => {
  if (browser) world = await webWorld({ browser });
});
after(async () => {
  await browser?.close();
  world?.stop();
});

type Page = import("playwright-core").Page;

const it = (name: string, run: () => Promise<void>) => test(name, { skip: browser ? false : MISSING, timeout: 120_000 }, run);
const MODULE = /\/web\/figure3d\.[A-Z0-9]+\.js$/;

const drawn = (page: Page) => page.locator(".figure3d[data-whole=true] canvas").waitFor({ timeout: 30_000 });

function footage(page: Page) {
  const sources = new Set<string>();
  page.on("request", (r) => {
    if (/\.(mp4|webp)$/.test(r.url())) sources.add(r.url());
  });
  return sources;
}

function onlyStill(sources: Set<string>) {
  assert.equal(sources.size, 1, [...sources].join(", "));
  const url = new URL([...sources][0]!);
  assert.equal(url.origin, DESK);
  assert.match(url.pathname, /^\/web\/turn\.[a-z0-9]+\.webp$/i);
}

const canTurn = (page: Page) => page.evaluate(`Boolean(HTMLVideoElement.prototype.requestVideoFrameCallback && document.createElement('video').canPlayType('video/mp4; codecs="avc1.640032"'))`);

// Exercise motion without WebGL, regardless of how many cores the CI runner has.
const normalDevice = `
  Object.defineProperties(navigator, {
    hardwareConcurrency: { value: 8, configurable: true },
    deviceMemory: { value: 8, configurable: true },
  });
  const get = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...args) {
    return kind.startsWith('webgl') ? null : get.call(this, kind, ...args);
  };
  window.__videos = [];
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    window.__videos.push(this);
    return play.call(this);
  };`;

/** The figure's box as pixels, encoded the same way each time, so two equal images are equal bytes. */
const shot = (page: Page) => page.locator(".figure3d").screenshot({ animations: "allow" });

it("the figure is fetched only after the page has loaded and gone idle, checked by its hash, and the form works while it is on its way", async () => {
  const { page, problems, context } = await world.open();
  const sources = footage(page);
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route(MODULE, async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  await until(async () => Boolean(await page.evaluate("document.querySelector('link[rel=modulepreload]')")), "the module asked for", 20_000);
  // Held at the network: the build sheet is already in use.
  await openStep(page, "brief");
  await page.getByLabel("Title", { exact: true }).fill("Supplier price check");
  assert.equal(await page.locator(".figure3d canvas").count(), 0, "nothing drawn before the module arrives");
  assert.equal(sources.size, 0, "no footage before the lazy module arrives");
  release();
  await drawn(page);
  onlyStill(sources);

  const timing = (await page.evaluate(`(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    const app = performance.getEntriesByType("resource").find((r) => /\\/web\\/app\\./.test(r.name));
    const figure = performance.getEntriesByType("resource").find((r) => /\\/web\\/figure3d\\./.test(r.name));
    return { loaded: nav.loadEventEnd, app: app && app.responseEnd, figure: figure && figure.startTime };
  })()`)) as { loaded: number; app: number; figure: number };
  assert.ok(timing.figure >= timing.loaded, `fetched at ${Math.round(timing.figure)} ms, after the page loaded at ${Math.round(timing.loaded)} ms`);
  const preload = (await page.evaluate("(() => { const l = document.querySelector('link[rel=modulepreload]'); return { href: l.getAttribute('href'), integrity: l.integrity }; })()")) as { href: string; integrity: string };
  const manifest = JSON.parse(readFileSync(join(world.dir, "manifest.json"), "utf8")) as { files: { path: string }[] };
  assert.ok(manifest.files.some((f) => `/web/${f.path}` === preload.href), "the module is one of the build's own files");
  assert.match(preload.integrity, /^sha384-[A-Za-z0-9+/]{64}$/);
  assert.deepEqual(problems, []);
  await context.close();
});

it("the accessibility tree is the same with the figure and without it, and its box is hidden and takes no pointer", async () => {
  // Both pages read one clock, so a due date picked from it is the same in each, whenever the two loads happen.
  const at = Date.now();
  const tree = async (block: boolean) => {
    const { page, problems, context } = await world.open();
    await page.clock.setFixedTime(at);
    if (block) await page.route(MODULE, (route) => route.abort());
    await fillJob(page);
    if (block) await page.waitForTimeout(3_000);
    else await drawn(page);
    // The live line speaks once the build has been still for a moment; both trees are read after it.
    await page.waitForTimeout(1_000);
    const snapshot = await page.locator("body").ariaSnapshot();
    const box = (await page.evaluate("(() => { const b = document.querySelector('.figure3d'); return { hidden: b.getAttribute('aria-hidden'), pointer: getComputedStyle(b).pointerEvents }; })()")) as { hidden: string; pointer: string };
    assert.deepEqual(problems, []);
    await context.close();
    return { snapshot: snapshot.replace(/figure=[0-9a-f-]+/g, "figure=…").replace(/0x[0-9a-fA-F]{40}/g, "0x…"), box };
  };
  const [shown, blocked] = [await tree(false), await tree(true)];
  assert.equal(shown.snapshot, blocked.snapshot);
  assert.deepEqual(shown.box, { hidden: "true", pointer: "none" });
});

it("reduced motion shows the bundled still, and allowing motion turns the mech where H.264 is supported", async () => {
  const { page, problems, context } = await world.open({ width: 1024, height: 720 });
  const sources = footage(page);
  await page.addInitScript(normalDevice);
  await fillJob(page);
  await drawn(page);
  await page.waitForTimeout(500);
  const still = await shot(page);
  await page.waitForTimeout(500);
  assert.ok(still.equals(await shot(page)), "no motion with the preference set");
  onlyStill(sources);

  const playable = await canTurn(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  if (playable) {
    await until(async () => Boolean(await page.evaluate("window.__videos.some(v => !v.paused && v.readyState >= 2 && v.currentTime > 2.3)")), "a decoded turn", 15_000);
    const clip = [...sources].find((url) => url.endsWith(".mp4"));
    assert.ok(clip);
    assert.equal(new URL(clip).origin, DESK);
    assert.match(new URL(clip).pathname, /^\/web\/turn\.[a-z0-9]+\.mp4$/i);
    const first = await shot(page);
    await page.waitForTimeout(600);
    assert.ok(!first.equals(await shot(page)), "the canvas shows successive video frames");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await until(async () => Boolean(await page.evaluate("window.__videos.every(v => v.paused)")), "playback paused");
  } else {
    await page.waitForTimeout(500);
    onlyStill(sources);
  }
  assert.ok(still.equals(await shot(page)), "the poster remains available without motion");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a blocked module, or one that is not the build's, leaves the page whole and shows nothing", async () => {
  for (const how of ["blocked", "altered"] as const) {
    const { page, problems, context } = await world.open();
    const sources = footage(page);
    await page.route(MODULE, async (route) => {
      if (how === "blocked") return route.abort();
      const file = new URL(route.request().url()).pathname.replace(/^\/web\//, "");
      await route.fulfill({ contentType: "text/javascript", body: `${readFileSync(join(world.dir, file), "utf8")}\n// altered` });
    });
    await fillJob(page);
    await page.waitForTimeout(3_000);
    assert.equal(await page.locator(".figure3d canvas").count(), 0, how);
    assert.equal(sources.size, 0, how);
    await openStep(page, "review");
    await page.getByRole("button", { name: "Connect a wallet and get a quote" }).waitFor();
    assert.equal(await page.getByText("This page stopped").count(), 0);
    // The browser itself reports a module that fails its integrity check, which is how this one was refused; the page
    // adds nothing.
    if (how === "altered") assert.ok(problems.some((p) => /integrity/i.test(p)), "refused by its hash");
    assert.deepEqual(problems.filter((p) => !/integrity/i.test(p)), [], how);
    await context.close();
  }
});

it("leaving the build sheet stops playback and releases the video source on every visit", async () => {
  const { page, problems, context } = await world.open({ motion: "no-preference" });
  await page.addInitScript(normalDevice);
  await page.goto(`${DESK}/hire#product=job`);
  const playable = await canTurn(page);
  for (let i = 0; i < 5; i++) {
    await heading(page, "Hire an agent for a job");
    await drawn(page);
    if (playable) await until(async () => Boolean(await page.evaluate("window.__videos.some(v => v.hasAttribute('src') && !v.paused)")), "playback started");
    assert.equal(await page.locator(".figure3d canvas").count(), 1);
    await page.getByRole("link", { name: "Your work" }).first().click();
    await page.waitForURL(/\/work$/);
    assert.equal(await page.locator(".figure3d").count(), 0);
    await until(async () => Boolean(await page.evaluate("window.__videos.every(v => v.paused && !v.hasAttribute('src'))")), "all videos released");
    await page.goBack();
  }
  await drawn(page);
  assert.equal(await page.locator(".figure3d canvas").count(), 1);
  assert.deepEqual(problems, []);
  await context.close();
});

/** A PNG's pixels as RGBA rows: Playwright's screenshots are 8-bit RGBA or RGB, filtered per row. */
function pixelsOf(png: Buffer) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const channels = png[25] === 6 ? 4 : 3;
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x]!;
      const a = x >= channels ? out[y * stride + x - channels]! : 0;
      const b = y > 0 ? out[(y - 1) * stride + x]! : 0;
      const c = x >= channels && y > 0 ? out[(y - 1) * stride + x - channels]! : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      out[y * stride + x] = (v + [0, a, b, (a + b) >> 1, paeth][filter]!) & 255;
    }
  }
  const luma = (x: number, y: number) => {
    const i = y * stride + x * channels;
    return 0.2126 * out[i]! + 0.7152 * out[i + 1]! + 0.0722 * out[i + 2]!;
  };
  return { width, height, luma };
}

/** The rows holding the figure's light, and its brightest pixel. */
function extent(png: Buffer, floor = 40) {
  const { width, height, luma } = pixelsOf(png);
  let top = -1;
  let bottom = -1;
  let brightest = 0;
  for (let y = 0; y < height; y++) {
    let lit = 0;
    for (let x = 0; x < width; x++) {
      const l = luma(x, y);
      brightest = Math.max(brightest, l);
      if (l > floor) lit++;
    }
    if (lit >= 2) {
      if (top < 0) top = y;
      bottom = y;
    }
  }
  return { height: top < 0 ? 0 : bottom - top + 1, brightest };
}

it("at 1440 by 900 the mech fits in the column from the first frame and brightens as the order fills in", async () => {
  const { page, problems, context } = await world.open({ width: 1440, height: 900 });
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  await drawn(page);
  const canvas = page.locator(".figure3d canvas");
  assert.equal(await canvas.getAttribute("width"), "624");
  assert.equal(await canvas.getAttribute("height"), "1120");
  assert.equal(await page.evaluate("getComputedStyle(document.querySelector('.figure3d canvas')).objectFit"), "contain");
  const box = (await page.locator(".aside .figure3d").boundingBox())!;
  const header = (await page.locator(".site-header").boundingBox())!;
  const line = (await page.locator(".order-line").boundingBox())!;
  assert.ok(box.y >= header.y + header.height && box.y + box.height <= line.y, `the figure's box (${box.y} to ${box.y + box.height}) sits between the header and the order line (${line.y})`);
  const empty = extent(await shot(page), 12);
  assert.ok(empty.height > box.height * 0.6, `the whole figure shows before anything is answered: ${empty.height} of ${box.height} px`);

  await openStep(page, "brief");
  await page.getByLabel("Title", { exact: true }).fill("Market scan of x402 sellers");
  await page.getByLabel("Brief", { exact: true }).fill("Find the five largest x402 sellers on Base and list each with its price, what it sells and a source.");
  await page.locator("#step-brief-body").getByRole("button", { name: "Continue" }).click();
  await openStep(page, "terms");
  await page.getByLabel("Price", { exact: true }).fill("10");
  await page.getByRole("button", { name: "In 3 days" }).click();
  await page.getByLabel("Reviewer wallet").fill(SECOND_WALLET);
  await openStep(page, "skills");
  await page.locator("#step-skills-body").getByRole("button", { name: "Continue" }).click();
  await page.waitForTimeout(500);
  const whole = extent(await shot(page));
  assert.ok(whole.height >= 900 * 0.58 && whole.height <= box.height, `the answered figure is ${whole.height} px tall in a window 900 px high and a box ${box.height} px high`);
  assert.ok(whole.brightest > empty.brightest, "the order fills it with light");
  assert.deepEqual(problems, []);
  await context.close();
});

it("limited devices and browsers without video support get just the local still, even without WebGL", async () => {
  const cases = {
    "two cores": "Object.defineProperty(navigator, 'hardwareConcurrency', { value: 2 })",
    "low memory": "Object.defineProperty(navigator, 'deviceMemory', { value: 2 })",
    "save data": "Object.defineProperty(navigator, 'connection', { value: Object.assign(new EventTarget(), { saveData: true }) })",
    "reduced data": "const media = window.matchMedia; window.matchMedia = q => media(q.includes('prefers-reduced-data') ? 'all' : q)",
    "no codec": "HTMLMediaElement.prototype.canPlayType = () => ''",
    "no frame callbacks": "HTMLVideoElement.prototype.requestVideoFrameCallback = undefined",
  };
  for (const [what, script] of Object.entries(cases)) {
    const { page, problems, context } = await world.open({ motion: "no-preference" });
    const sources = footage(page);
    await page.addInitScript(`${normalDevice}
${script};`);
    await fillJob(page);
    await drawn(page);
    await openStep(page, "review");
    await page.getByRole("button", { name: "Connect a wallet and get a quote" }).waitFor();
    assert.ok(extent(await shot(page)).height > 300, what);
    onlyStill(sources);
    assert.equal(await page.evaluate("window.__videos.length"), 0, what);
    assert.deepEqual(problems, [], what);
    await context.close();
  }
});

it("denied playback leaves the complete still and a working hire form", async () => {
  const { page, problems, context } = await world.open({ motion: "no-preference" });
  const sources = footage(page);
  await page.addInitScript(`
    ${normalDevice}
    HTMLMediaElement.prototype.canPlayType = () => 'probably';
    HTMLMediaElement.prototype.play = function () {
      window.__videos.push(this);
      return Promise.reject(new DOMException('Playback denied', 'NotAllowedError'));
    };`);
  await fillJob(page);
  await drawn(page);
  await until(async () => Boolean(await page.evaluate("window.__videos.length")), "playback attempted");
  await page.waitForTimeout(500);
  const first = await shot(page);
  assert.ok(extent(first).height > 300);
  assert.ok([...sources].some((url) => url.endsWith(".webp")));
  await page.waitForTimeout(500);
  assert.ok(first.equals(await shot(page)));
  await openStep(page, "review");
  await page.getByRole("button", { name: "Connect a wallet and get a quote" }).waitFor();
  assert.deepEqual(problems, []);
  await context.close();
});

it("no task of more than 50 ms runs between the form becoming usable and the figure being whole", async () => {
  const { page, problems, context } = await world.open({ width: 1440, height: 900 });
  // Every long task the page runs, from its first moment; Chromium reports them, other engines do not.
  await page.addInitScript(`window.__long = []; try { new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: "longtask", buffered: true }); } catch {}`);
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  await openStep(page, "brief");
  await page.getByLabel("Title", { exact: true }).waitFor();
  const usable = (await page.evaluate("performance.now()")) as number;
  await drawn(page);
  const whole = (await page.evaluate("performance.now()")) as number;
  const long = ((await page.evaluate("window.__long")) as [number, number][]).filter(([start, length]) => start + length > usable && start < whole);
  if (browser!.browserType().name() === "chromium") assert.deepEqual(long.filter(([, length]) => length > 50), [], `between ${Math.round(usable)} and ${Math.round(whole)} ms`);
  assert.deepEqual(problems, []);
  await context.close();
});
