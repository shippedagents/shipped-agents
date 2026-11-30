// Loads every page of the built site in Chromium, served with the host's headers (headers.json, through serve.mjs), at
// a desktop and a phone width, and fails on:
//
// - an axe violation: the WCAG 2.2 A and AA rules, and heading order;
// - a content security policy violation, a console error, a script error or a failed request;
// - a table, diagram or code block that scrolls without being a keyboard stop, or that is one without scrolling.
//
// Two behaviours that only a browser shows are checked once at desktop width: Ctrl K opens search and it returns
// results under the policy, and a link into a closed tab opens it.
//
//   node scripts/check-a11y.mjs        exit 1 on any problem
//
// Needs the Chromium build playwright-core expects (npx playwright-core install chromium).
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { chromium } from "playwright-core";
import { serve } from "./serve.mjs";

const DIST = join(import.meta.dirname, "..", "dist");
const AXE = readFileSync(join(import.meta.dirname, "..", "node_modules", "axe-core", "axe.min.js"), "utf8");
const RULES = { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }, rules: { "heading-order": { enabled: true } } };

const pages = [];
(function find(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) find(path);
    else if (entry.name === "index.html" || entry.name === "404.html") pages.push(`/${relative(DIST, path).replace(/index\.html$/, "")}`);
  }
})(DIST);

/** Two frames for this site's scripts, then until Expressive Code has made each scrolling code block, and only those, a
 *  keyboard stop, which it does a quarter of a second after layout. */
async function settled(page) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const code = () => [...document.querySelectorAll(".expressive-code pre")].every((pre) => !pre.getClientRects().length || pre.scrollWidth > pre.clientWidth === pre.hasAttribute("tabindex"));
  return page.waitForFunction(code, null, { timeout: 3000 }).then(() => null, () => "a code block that scrolls is not a keyboard stop, or one that does not scroll is");
}

/** Tables and diagrams that scroll and are not keyboard stops, or are stops and do not scroll, as problems. Waits for
 *  the fonts and gives the page's script up to two seconds to settle before it counts. */
const stops = async (page) => {
  await page.evaluate(() => document.fonts.ready);
  const measure = () =>
    [...document.querySelectorAll(".sl-markdown-content .sa-table, .sa-diagram")]
      .filter((box) => box.getClientRects().length)
      .map((box) => {
        const target = box.classList.contains("sa-table") ? box.querySelector("table") : box;
        return { kind: target.tagName === "TABLE" ? "a table" : "a diagram", scrolls: box.scrollWidth > box.clientWidth + 1, stop: target.tabIndex === 0 && target.hasAttribute("tabindex") };
      });
  await page.waitForFunction(`(${measure})().every((b) => b.scrolls === b.stop)`, null, { timeout: 2000 }).catch(() => {});
  return page.evaluate(`(${measure})()`).then((boxes) =>
    boxes.flatMap((b) => (b.scrolls && !b.stop ? [`${b.kind} scrolls sideways and is not a keyboard stop`] : !b.scrolls && b.stop ? [`${b.kind} that does not scroll is a keyboard stop`] : [])),
  );
};

async function smoke(page, base, problems) {
  const say = (message) => problems.push(`smoke (1440 px): ${message}`);

  await page.goto(`${base}/overview/`, { waitUntil: "load" });
  // Starlight builds the search box when the page is idle, and Ctrl K focuses it only once it exists: wait for it, as
  // a reader does, so a slow machine cannot type into nothing.
  const input = page.locator("site-search .pagefind-ui__search-input");
  if (!(await input.waitFor({ state: "attached", timeout: 15000 }).then(() => true, () => false))) say("the search box is never built");
  else {
    await page.keyboard.press("Control+k");
    if (!(await page.locator("site-search dialog[open]").count())) say("Ctrl K does not open search");
    else if (!(await input.evaluate((el) => el === document.activeElement))) say("Ctrl K does not put the cursor in the search box");
    else {
      await page.keyboard.type("refund");
      const found = await page.locator(".pagefind-ui__result").first().waitFor({ timeout: 15000 }).then(() => true, () => false);
      if (!found) say('search for "refund" shows no result');
    }
  }

  await page.goto(`${base}/hire/seat/`, { waitUntil: "load" });
  const closed = await page.evaluate(() => document.querySelector('[role="tabpanel"][hidden]')?.id);
  if (!closed) say("/hire/seat/ has no closed tab to link into");
  else {
    await page.goto(`${base}/hire/seat/#${closed}`, { waitUntil: "load" });
    await settled(page);
    const opened = await page.evaluate((id) => {
      const panel = document.getElementById(id);
      const top = panel.getBoundingClientRect().top;
      return !panel.hidden && top >= 0 && top < innerHeight;
    }, closed);
    if (!opened) say(`a link to /hire/seat/#${closed}, inside a closed tab, does not open the tab and show it`);
  }
}

const server = serve(0);
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;

const problems = [];
const browser = await chromium.launch();
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height } });
    await context.addInitScript(() => {
      window.__violations = [];
      document.addEventListener("securitypolicyviolation", (e) => window.__violations.push(`${e.effectiveDirective} blocked ${e.blockedURI || "inline code"}`));
    });
    const page = await context.newPage();
    let at = "";
    const say = (message) => problems.push(`${at} (${width} px): ${message}`);
    page.on("console", (m) => m.type() === "error" && say(`console error: ${m.text()}`));
    page.on("pageerror", (e) => say(`script error: ${e.message}`));
    page.on("requestfailed", (r) => say(`request failed: ${r.url()}`));
    page.on("response", (r) => r.status() >= 400 && say(`${r.status()} for ${r.url()}`));

    for (const path of pages) {
      at = path;
      await page.goto(base + path, { waitUntil: "load" });
      // Closed sections (the API's response fields) are opened, so what they hold is checked as a reader sees it.
      await page.evaluate(() => document.querySelectorAll(".sl-markdown-content details").forEach((d) => (d.open = true)));
      const code = await settled(page);
      if (code) say(code);
      for (const v of await page.evaluate(() => window.__violations)) say(`content security policy: ${v}`);
      for (const p of await stops(page)) say(p);
      await page.evaluate(AXE);
      const result = await page.evaluate((rules) => window.axe.run(document, rules), RULES);
      for (const v of result.violations) say(`${v.id}, ${v.impact}: ${v.help}. ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join("; ")}`);
    }
    if (width === 1440) {
      at = "smoke";
      await smoke(page, base, problems);
    }
    await context.close();
  }
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}

if (problems.length) {
  console.log(problems.join("\n"));
  console.log(`\n${problems.length} problems.`);
  process.exit(1);
}
console.log(`check-a11y: ${pages.length} pages at 1440 and 390 px under headers.json: no axe violation, no policy violation or console error, every scrolling box and only those a keyboard stop; search and links into tabs work.`);
