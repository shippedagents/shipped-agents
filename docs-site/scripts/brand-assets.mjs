// Draws the site's icons and its share card from the mark the web app uses (web/chrome.ts) and the brand's fonts, into
// public/. Run it after a change to the mark or the card's words, and commit the files it writes:
//
//   node scripts/brand-assets.mjs
//
// Needs the Chromium build playwright-core expects (npx playwright-core install chromium).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { MARK } from "../../web/chrome.ts";

const SITE = join(import.meta.dirname, "..");
const PUBLIC = join(SITE, "public");
const FONTS = join(SITE, "..", "web", "fonts");

const mark = (lines = "#edebe6") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="${MARK.frame}" fill="${lines}" fill-rule="evenodd"/>${MARK.lines.map((d) => `<path d="${d}" fill="${lines}"/>`).join("")}<path d="${MARK.s}" fill="#daba91"/></svg>`;

// The app's icon (drawn the same way in ops/build-web.ts): the mark on a black rounded square, so it reads on light and dark tab bars.
const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#050506"/><g transform="translate(10.5 10.5) scale(1.344)"><path d="${MARK.frame}" fill="#edebe6" fill-rule="evenodd"/>${MARK.lines.map((d) => `<path d="${d}" fill="#edebe6"/>`).join("")}<path d="${MARK.s}" fill="#daba91"/></g></svg>`;

writeFileSync(join(PUBLIC, "favicon.svg"), `${icon}\n`);

const font = (file) => readFileSync(join(FONTS, file)).toString("base64");
const faces = `
@font-face{font-family:Newsreader;font-weight:300;src:url(data:font/ttf;base64,${font("newsreader-300.ttf")})}
@font-face{font-family:Geist;font-weight:400;src:url(data:font/ttf;base64,${font("geist-400.ttf")})}
@font-face{font-family:"Geist Mono";font-weight:500;src:url(data:font/ttf;base64,${font("geist-mono-500.ttf")})}`;

const browser = await chromium.launch();
async function draw(file, width, height, body, css = "") {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.setContent(`<!doctype html><html><head><style>${faces}*{margin:0;box-sizing:border-box}html,body{width:${width}px;height:${height}px}${css}</style></head><body>${body}</body></html>`);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(PUBLIC, file), omitBackground: file.startsWith("favicon") });
  await page.close();
}

try {
  await draw("favicon.png", 64, 64, icon, "svg{width:64px;height:64px;display:block}");
  await draw("apple-touch-icon.png", 180, 180, `<div>${mark()}</div>`, "body{background:#050506;display:grid;place-items:center}div{width:120px;height:120px}svg{width:100%;height:100%}");
  await draw(
    "og.png",
    1200,
    630,
    `<main>
      <div class="lockup">${mark()}<span class="word">Shipped Agents</span><span class="docs">Docs</span></div>
      <h1>Documentation</h1>
      <p>AI agents for hire, built to order, and the bonds and jobs of Shipped on Robinhood Chain.</p>
      <div class="base"><span>docs.shippedagents.com</span><span>Robinhood Chain</span></div>
    </main>`,
    `body{background:#050506;color:#edebe6;-webkit-font-smoothing:antialiased}
     main{position:absolute;inset:0;padding:64px 80px}
     .lockup{display:flex;align-items:center;gap:16px}.lockup svg{width:56px;height:56px}
     .word{font:300 50px/1 Newsreader;letter-spacing:-.02em}
     .docs{margin-left:10px;padding-left:24px;border-left:2px solid rgba(237,235,230,.32);font:400 26px/1.3 Geist}
     h1{margin-top:72px;font:300 128px/.95 Newsreader;letter-spacing:-.04em}
     p{margin-top:28px;max-width:900px;font:400 28px/1.4 Geist;color:#a9a7a1}
     .base{position:absolute;left:80px;right:80px;bottom:52px;display:flex;justify-content:space-between;padding-top:22px;border-top:1px solid rgba(237,235,230,.16);font:500 17px/1 "Geist Mono";letter-spacing:.16em;text-transform:uppercase;color:#a9a7a1}`,
  );
} finally {
  await browser.close();
}
console.log("Wrote favicon.svg, favicon.png, apple-touch-icon.png and og.png in public/.");
