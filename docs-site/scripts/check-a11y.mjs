// Runs axe (WCAG 2.2 A and AA rules) on every page of the built site in Chromium, at a desktop and a phone width.
//
//   node scripts/check-a11y.mjs        exit 1 on any violation
//
// Needs the Chromium build playwright-core expects (npx playwright-core install chromium).
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, normalize, relative } from "node:path";
import { chromium } from "playwright-core";

const DIST = join(import.meta.dirname, "..", "dist");
const AXE = readFileSync(join(import.meta.dirname, "..", "node_modules", "axe-core", "axe.min.js"), "utf8");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ttf": "font/ttf" };

const pages = [];
(function find(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) find(path);
    else if (entry.name === "index.html" || entry.name === "404.html") pages.push(`/${relative(DIST, path).replace(/index\.html$/, "")}`);
  }
})(DIST);

const server = createServer((req, res) => {
  let file = normalize(join(DIST, decodeURIComponent(new URL(req.url, "http://x").pathname)));
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!file.startsWith(DIST) || !existsSync(file)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const problems = [];
const browser = await chromium.launch();
try {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height }, bypassCSP: true });
    const page = await context.newPage();
    for (const path of pages) {
      await page.goto(base + path, { waitUntil: "load" });
      await page.evaluate(AXE);
      const result = await page.evaluate(() => window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } }));
      for (const v of result.violations) {
        problems.push(`${path} (${width} px): ${v.id}, ${v.impact}: ${v.help}. ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join("; ")}`);
      }
    }
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
}

if (problems.length) {
  console.log(problems.join("\n"));
  console.log(`\n${problems.length} accessibility violations.`);
  process.exit(1);
}
console.log(`check-a11y: ${pages.length} pages at 1440 and 390 px, no axe violations.`);
