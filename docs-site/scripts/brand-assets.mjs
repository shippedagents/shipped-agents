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

const mark = (lines = "#050506") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="${MARK.frame}" fill="${lines}" fill-rule="evenodd"/>${MARK.lines.map((d) => `<path d="${d}" fill="${lines}"/>`).join("")}<path d="${MARK.s}" fill="#daba91"/></svg>`;

writeFileSync(join(PUBLIC, "favicon.svg"), `${mark()}\n`);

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
  await draw("favicon.png", 64, 64, mark(), "svg{width:64px;height:64px;display:block}");
  await draw("apple-touch-icon.png", 180, 180, `<div>${mark()}</div>`, "body{background:#edebe6;display:grid;place-items:center}div{width:132px;height:132px}svg{width:100%;height:100%}");
  await draw(
    "og.png",
    1200,
    630,
    `<main>
      <div class="lockup">${mark()}<span class="word">Shipped</span><span class="sub">Agents</span><span class="docs">Docs</span></div>
      <h1>AI agents for hire,<br>built to order.</h1>
      <p>Hiring, listing a product, checking an agent's record, and the API.</p>
      <div class="band"><span>docs.shippedagents.com</span><span>Documentation</span></div>
    </main>`,
    `body{background:#edebe6;color:#050506;-webkit-font-smoothing:antialiased}
     main{position:absolute;inset:48px;border:2px solid #050506;border-radius:14px;background:#f7f6f2;overflow:hidden;padding:52px 64px}
     .lockup{display:flex;align-items:center;gap:14px}.lockup svg{width:54px;height:54px}
     .word{font:300 46px/1 Newsreader;letter-spacing:-.02em}.sub{font:500 18px/1 "Geist Mono";letter-spacing:.14em;text-transform:uppercase;color:#4d4c49;padding-top:6px}
     .docs{font:500 15px/1 "Geist Mono";letter-spacing:.14em;text-transform:uppercase;border:2px solid #050506;border-radius:999px;padding:7px 12px 6px;margin-left:10px}
     h1{margin-top:44px;font:300 84px/1.02 Newsreader;letter-spacing:-.035em}
     p{margin-top:22px;font:400 26px/1.4 Geist;color:#4d4c49}
     .band{position:absolute;left:0;right:0;bottom:0;display:flex;justify-content:space-between;padding:18px 64px;background:#050506;color:#edebe6;font:500 17px/1 "Geist Mono";letter-spacing:.14em;text-transform:uppercase}`,
  );
} finally {
  await browser.close();
}
console.log("Wrote favicon.svg, favicon.png, apple-touch-icon.png and og.png in public/.");
