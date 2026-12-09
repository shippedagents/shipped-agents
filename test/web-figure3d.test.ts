import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { FIGURE_VERSION } from "../src/figure/version.ts";
import { DESK, fillJob, heading, openStep, SECOND_WALLET } from "./web-flows.ts";
import { until } from "./desk-world.ts";
import { launch, webWorld, type WebWorld } from "./web-world.ts";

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

const it = (name: string, run: () => Promise<void>) => test(name, { skip: browser ? false : "Playwright's Chromium is not in the local cache (npx playwright-core install chromium)", timeout: 120_000 }, run);
const MODULE = /\/web\/figure3d\.[A-Z0-9]+\.js$/;

const drawn = (page: Page) => until(async () => Boolean(await page.evaluate("(() => { const c = document.querySelector('.figure3d canvas'); return Boolean(c && c.width > 300); })()")), "the figure drawn", 30_000);
/** The figure's box as pixels, encoded the same way each time, so two equal images are equal bytes. */
const shot = (page: Page) => page.locator(".figure3d").screenshot({ animations: "allow" });

it("the figure is fetched only after the page has loaded and gone idle, checked by its hash, and the form works while it is on its way", async () => {
  const { page, problems, context } = await world.open({ figure: true });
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
  release();
  await drawn(page);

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
    const { page, problems, context } = await world.open({ figure: true });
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

it("reduced motion holds one view still, and without it the figure turns", async () => {
  const twoFrames = async (motion: "reduce" | "no-preference") => {
    // A smaller window keeps each screenshot of the figure quick.
    const { page, problems, context } = await world.open({ figure: true, motion, width: 1024, height: 720 });
    await fillJob(page);
    await drawn(page);
    // Held still, the figure is compared once it is whole: built a part at a time, it changes until then, for seconds
    // where WebGL is drawn in software. Turning, it differs from frame to frame whether whole or not.
    if (motion === "reduce") await page.locator(".figure3d[data-whole=true]").waitFor({ timeout: 60_000 });
    await page.waitForTimeout(2_500);
    const first = await shot(page);
    await page.waitForTimeout(1_000);
    const second = await shot(page);
    assert.deepEqual(problems, []);
    await context.close();
    return first.equals(second);
  };
  assert.equal(await twoFrames("reduce"), true, "two frames a second apart are the same");
  assert.equal(await twoFrames("no-preference"), false, "the figure turns");
});

it("a blocked module, or one that is not the build's, leaves the page whole and shows nothing", async () => {
  for (const how of ["blocked", "altered"] as const) {
    const { page, problems, context } = await world.open({ figure: true });
    await page.route(MODULE, async (route) => {
      if (how === "blocked") return route.abort();
      const file = new URL(route.request().url()).pathname.replace(/^\/web\//, "");
      await route.fulfill({ contentType: "text/javascript", body: `${readFileSync(join(world.dir, file), "utf8")}\n// altered` });
    });
    await fillJob(page);
    await page.waitForTimeout(3_000);
    assert.equal(await page.locator(".figure3d canvas").count(), 0, how);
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

it("leaving the page releases the figure: twenty visits to the build sheet and away leave no WebGL context behind", async () => {
  const { page, problems, context } = await world.open({ figure: true });
  const warnings: string[] = [];
  page.on("console", (m) => {
    if (/too many active webgl contexts|context lost/i.test(m.text())) warnings.push(m.text());
  });
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  await drawn(page);
  for (let i = 0; i < 20; i++) {
    await page.getByRole("link", { name: "Your work" }).first().click();
    await page.waitForURL(/\/work$/);
    assert.equal(await page.locator(".figure3d").count(), 0);
    await page.goBack();
    await heading(page, "Hire an agent for a job");
    await drawn(page);
  }
  assert.equal(await page.locator(".figure3d canvas").count(), 1);
  // Chromium warns once more than sixteen contexts are alive, and drops the oldest; each visit's was released.
  assert.deepEqual(warnings, []);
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

it("at 1440 by 900 the figure stands whole from the first frame, faint until the order fills it, most of the window's height and within the column", async () => {
  const { page, problems, context } = await world.open({ figure: true, width: 1440, height: 900 });
  // One seed, so the figure's own height does not vary from run to run.
  await page.goto(`${DESK}/hire#product=job&figure=8a3f1c2e-5b7d-4e9a-8c1f-2d3e4f5a6b7c&version=${FIGURE_VERSION}`);
  await heading(page, "Hire an agent for a job");
  // Built a part at a time in idle slices: measured once whole.
  await page.locator(".figure3d[data-whole=true]").waitFor({ timeout: 60_000 });
  await page.waitForTimeout(1_000);
  const box = (await page.locator(".aside .figure3d").boundingBox())!;
  const header = (await page.locator(".site-header").boundingBox())!;
  const line = (await page.locator(".order-line").boundingBox())!;
  assert.ok(box.y >= header.y + header.height && box.y + box.height <= line.y, `the figure's box (${box.y} to ${box.y + box.height}) sits between the header and the order line (${line.y})`);
  const empty = extent(await shot(page), 12);
  // The form's secondary text, the brightest the empty order's figure may be.
  const secondary = (await page.evaluate("(() => { const c = getComputedStyle(document.querySelector('.lede')).color.match(/\\d+/g).map(Number); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; })()")) as number;
  assert.ok(empty.height > box.height * 0.6, `the whole figure shows before anything is answered: ${empty.height} of ${box.height} px`);
  assert.ok(empty.brightest <= secondary, `the empty order's figure (${Math.round(empty.brightest)}) is no brighter than the secondary text (${Math.round(secondary)})`);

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
  await page.waitForTimeout(2_500);
  const whole = extent(await shot(page));
  assert.ok(whole.height >= 900 * 0.58 && whole.height <= box.height, `the answered figure is ${whole.height} px tall in a window 900 px high and a box ${box.height} px high`);
  assert.ok(whole.brightest > empty.brightest, "the order fills it with light");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a device that reports few cores or little memory does without the figure: nothing fetched, nothing drawn, the page whole", async () => {
  for (const [what, field] of [["two cores", "hardwareConcurrency"], ["2 GB of memory", "deviceMemory"]] as const) {
    const { page, problems, context } = await world.open({ figure: true });
    const asked: string[] = [];
    page.on("request", (r) => {
      if (MODULE.test(r.url())) asked.push(r.url());
    });
    await page.addInitScript(`Object.defineProperty(Navigator.prototype, ${JSON.stringify(field)}, { get: () => 2 })`);
    await fillJob(page);
    await page.waitForTimeout(3_000);
    assert.deepEqual(asked, [], `${what}: the module is not fetched`);
    assert.equal(await page.locator(".figure3d canvas").count(), 0, what);
    await openStep(page, "review");
    await page.getByRole("button", { name: "Connect a wallet and get a quote" }).waitFor();
    assert.deepEqual(problems, []);
    await context.close();
  }
});

test("no task of more than 50 ms runs between the form becoming usable and the figure being whole", { timeout: 120_000 }, async (t) => {
  if (!browser) return t.skip("Playwright's Chromium is not in the local cache (npx playwright-core install chromium)");
  const { page, problems, context } = await world.open({ width: 1440, height: 900 });
  // Every long task the page runs, from its first moment; Chromium reports them, other engines do not.
  await page.addInitScript(`window.__long = []; try { new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: "longtask", buffered: true }); } catch {}`);
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  await openStep(page, "brief");
  await page.getByLabel("Title", { exact: true }).waitFor();
  const usable = (await page.evaluate("performance.now()")) as number;
  const renderer = (await page.evaluate("(() => { const gl = document.createElement('canvas').getContext('webgl2'); const e = gl && gl.getExtension('WEBGL_debug_renderer_info'); return e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : ''; })()")) as string;
  if (/SwiftShader/i.test(renderer)) {
    await context.close();
    // Drawn in software, each part's first draw holds the main thread for hundreds of milliseconds: the budget is a GPU's.
    return t.skip("WebGL is drawn in software here (SwiftShader); the 50 ms budget holds where a GPU draws it");
  }
  await page.locator(".figure3d[data-whole=true]").waitFor({ timeout: 60_000 });
  const whole = (await page.evaluate("performance.now()")) as number;
  const long = ((await page.evaluate("window.__long")) as [number, number][]).filter(([start, length]) => start + length > usable && start < whole);
  if (browser!.browserType().name() === "chromium") assert.deepEqual(long.filter(([, length]) => length > 50), [], `between ${Math.round(usable)} and ${Math.round(whole)} ms`);
  assert.deepEqual(problems, []);
  await context.close();
});

it("where WebGL is drawn in software, or only with a major performance caveat, the page leaves the figure out: nothing fetched, nothing drawn", async () => {
  const cases = {
    // A renderer string naming a software rasteriser, as SwiftShader and llvmpipe report themselves.
    "a software renderer": `(() => { const get = WebGL2RenderingContext.prototype.getParameter; WebGL2RenderingContext.prototype.getParameter = function (p) { const info = this.getExtension("WEBGL_debug_renderer_info"); return info && p === info.UNMASKED_RENDERER_WEBGL ? "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)" : get.call(this, p); }; })()`,
    // A browser that honours failIfMajorPerformanceCaveat and has only a slow path.
    "a major performance caveat": `(() => { const get = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (kind, options) { return options && options.failIfMajorPerformanceCaveat ? null : get.call(this, kind, options); }; })()`,
  };
  for (const [what, script] of Object.entries(cases)) {
    const { page, problems, context } = await world.open();
    const asked: string[] = [];
    page.on("request", (r) => {
      if (MODULE.test(r.url())) asked.push(r.url());
    });
    await page.addInitScript(script);
    await fillJob(page);
    await page.waitForTimeout(3_000);
    assert.deepEqual(asked, [], `${what}: the module is not fetched`);
    assert.equal(await page.locator(".figure3d canvas").count(), 0, what);
    assert.deepEqual(problems, []);
    await context.close();
  }
});
