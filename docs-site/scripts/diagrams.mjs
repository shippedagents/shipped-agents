// Draws every ```mermaid block in the site's sources to an SVG in diagrams/, keyed by a hash of its source, so the
// site serves diagrams without running Mermaid in the reader's browser.
//
//   node scripts/diagrams.mjs           draw the missing ones and remove those no page uses
//   node scripts/diagrams.mjs --check   exit 1 when a diagram is missing or unused
//
// Drawing needs the Chromium build playwright-core expects (npx playwright-core install chromium).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PAGES } from "../pages.mjs";
import { diagramFile, diagramKey } from "./diagram-key.mjs";

const SITE = join(import.meta.dirname, "..");
const ROOT = join(SITE, "..");
const OUT = join(SITE, "diagrams");

const sources = PAGES.filter((p) => p.source).flatMap((p) => [...readFileSync(join(ROOT, p.source), "utf8").matchAll(/^```mermaid\n([\s\S]*?)^```$/gm)].map((m) => ({ page: p.source, code: m[1] })));
const wanted = new Map(sources.map((s) => [diagramKey(s.code), s]));
mkdirSync(OUT, { recursive: true });
const have = new Set(readdirSync(OUT).filter((f) => f.endsWith(".svg")).map((f) => basename(f, ".svg")));
const missing = [...wanted.keys()].filter((k) => !have.has(k));
const unused = [...have].filter((k) => !wanted.has(k));

if (process.argv.includes("--check")) {
  for (const k of missing) console.log(`missing: the diagram in ${wanted.get(k).page} (${k})`);
  for (const k of unused) console.log(`unused: diagrams/${k}.svg`);
  console.log(missing.length || unused.length ? "Run npm run diagrams and commit diagrams/." : `${wanted.size} diagrams, all drawn.`);
  process.exit(missing.length || unused.length ? 1 : 0);
}

for (const k of unused) rmSync(join(OUT, `${k}.svg`));
if (missing.length === 0) {
  console.log(`${wanted.size} diagrams, all drawn.`);
  process.exit(0);
}

const { chromium } = await import("playwright-core");
const font = (file) => readFileSync(join(ROOT, "web/fonts", file)).toString("base64");
const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent(`<!doctype html><html><head><style>
@font-face{font-family:Geist;font-weight:400;src:url(data:font/ttf;base64,${font("geist-400.ttf")})}
@font-face{font-family:Geist;font-weight:500;src:url(data:font/ttf;base64,${font("geist-500.ttf")})}
@font-face{font-family:"Geist Mono";font-weight:400;src:url(data:font/ttf;base64,${font("geist-mono-400.ttf")})}
body{font-family:Geist}</style></head><body><div id="out"></div></body></html>`);
await page.addScriptTag({ path: join(SITE, "node_modules/mermaid/dist/mermaid.min.js") });
await page.evaluate(() => document.fonts.ready);

// The app's black page: white text and fine grey lines on card stock, gold only for the start and end of a flow.
const config = {
  startOnLoad: false,
  securityLevel: "strict",
  deterministicIds: true,
  theme: "base",
  fontFamily: "Geist, sans-serif",
  themeVariables: {
    darkMode: true,
    fontFamily: "Geist, sans-serif",
    fontSize: "14px",
    background: "#0a0a0b",
    mainBkg: "#111113",
    primaryColor: "#111113",
    primaryBorderColor: "#807e79",
    primaryTextColor: "#edebe6",
    secondaryColor: "#231f1b",
    secondaryBorderColor: "#daba91",
    secondaryTextColor: "#edebe6",
    tertiaryColor: "#0a0a0b",
    tertiaryBorderColor: "#4f4e4c",
    tertiaryTextColor: "#edebe6",
    lineColor: "#a9a7a1",
    textColor: "#edebe6",
    nodeTextColor: "#edebe6",
    clusterBkg: "#0a0a0b",
    clusterBorder: "#4f4e4c",
    titleColor: "#edebe6",
    edgeLabelBackground: "#0a0a0b",
    actorBkg: "#111113",
    actorBorder: "#a9a7a1",
    actorTextColor: "#edebe6",
    actorLineColor: "#4f4e4c",
    signalColor: "#a9a7a1",
    signalTextColor: "#edebe6",
    labelBoxBkgColor: "#231f1b",
    labelBoxBorderColor: "#daba91",
    labelTextColor: "#edebe6",
    loopTextColor: "#edebe6",
    noteBkgColor: "#1a1a1c",
    noteBorderColor: "#807e79",
    noteTextColor: "#edebe6",
    activationBkgColor: "#1a1a1c",
    activationBorderColor: "#807e79",
    sequenceNumberColor: "#050506",
    altSectionBkgColor: "#0a0a0b",
    stateBkg: "#111113",
    stateBorder: "#a9a7a1",
    compositeBackground: "#0a0a0b",
    compositeTitleBackground: "#111113",
    specialStateColor: "#edebe6",
    innerEndBackground: "#edebe6",
    transitionColor: "#a9a7a1",
    transitionLabelColor: "#edebe6",
    stateLabelColor: "#edebe6",
  },
  flowchart: { htmlLabels: false, curve: "basis", padding: 12 },
  sequence: { useMaxWidth: true, mirrorActors: false },
  state: { useMaxWidth: true },
};

try {
  for (const key of missing) {
    const { page: from, code } = wanted.get(key);
    const svg = await page.evaluate(
      async ({ code, config, key }) => {
        window.mermaid.initialize({ ...config, deterministicIDSeed: key });
        const { svg } = await window.mermaid.render(`d-${key}`, code);
        return svg;
      },
      { code, config, key },
    );
    writeFileSync(diagramFile(code), `${svg}\n`);
    console.log(`drew the diagram in ${from} (${key})`);
  }
} finally {
  await browser.close();
}
