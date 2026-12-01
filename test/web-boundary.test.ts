import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { launch } from "./web-world.ts";

type Browser = NonNullable<Awaited<ReturnType<typeof launch>>>;

/** The error boundary in Chromium around a child that throws while it renders, as a page meets a value it cannot draw. */
let browser: Browser | null = null;
let script = "";

before(async () => {
  browser = await launch();
  const out = await build({
    stdin: {
      contents: `import { render } from "preact";
import { Boundary } from "./web/boundary.tsx";
function Breaks() { throw new RangeError("Invalid time value"); }
render(<Boundary><p>Before</p><Breaks /></Boundary>, document.getElementById("app"));`,
      loader: "tsx",
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    jsxImportSource: "preact",
    logLevel: "silent",
  });
  script = out.outputFiles[0]!.text;
});
after(async () => {
  await browser?.close();
});

test("a page that throws while it renders shows a plain page with two ways on, and starting again clears only the kept builds", async (t) => {
  if (!browser) return t.skip("Playwright's Chromium is not in the local cache (npx playwright-core install chromium)");
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("http://desk.test/**", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><div id="app"></div><p id="where">${new URL(route.request().url()).pathname}</p>` }));
    await page.goto("http://desk.test/hire");
    await page.evaluate(() => {
      sessionStorage.setItem("sa:build:console", "{}");
      localStorage.setItem("sa:build:console", "{}");
      localStorage.setItem("sa:hire:6f1c0b8e-4a2d-4d3e-9b1a-2c5d7e8f9a0b", "{}");
    });
    await page.addScriptTag({ content: script });
    await page.getByRole("heading", { name: "This page stopped" }).waitFor();
    assert.match((await page.locator("#app").textContent()) ?? "", /^This page stoppedSomething in it could not be shown\. Nothing was signed or paid because of it\.Start a new buildReload$/);
    await page.getByRole("button", { name: "Start a new build" }).click();
    await page.waitForURL("http://desk.test/hire");
    const kept = await page.evaluate(() => [Object.keys(sessionStorage), Object.keys(localStorage)]);
    assert.deepEqual(kept, [[], ["sa:hire:6f1c0b8e-4a2d-4d3e-9b1a-2c5d7e8f9a0b"]], "the builds are cleared and the saved hire stays");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
