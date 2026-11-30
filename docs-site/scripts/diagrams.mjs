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

// The brand on a light ground: ink lines and text on paper, gold only for the start and end of a flow.
const config = {
  startOnLoad: false,
  securityLevel: "strict",
  deterministicIds: true,
  theme: "base",
  fontFamily: "Geist, sans-serif",
  themeVariables: {
    fontFamily: "Geist, sans-serif",
    fontSize: "14px",
    background: "#f7f6f2",
    primaryColor: "#f7f6f2",
    primaryBorderColor: "#050506",
    primaryTextColor: "#050506",
    secondaryColor: "#efe2cf",
    secondaryBorderColor: "#050506",
    tertiaryColor: "#edebe6",
    tertiaryBorderColor: "#5f5e5a",
    lineColor: "#050506",
    textColor: "#050506",
    clusterBkg: "#edebe6",
    clusterBorder: "#5f5e5a",
    edgeLabelBackground: "#f7f6f2",
    actorBkg: "#f7f6f2",
    actorBorder: "#050506",
    actorTextColor: "#050506",
    actorLineColor: "#5f5e5a",
    signalColor: "#050506",
    signalTextColor: "#050506",
    labelBoxBkgColor: "#efe2cf",
    labelBoxBorderColor: "#050506",
    labelTextColor: "#050506",
    loopTextColor: "#050506",
    noteBkgColor: "#efe2cf",
    noteBorderColor: "#050506",
    noteTextColor: "#050506",
    activationBkgColor: "#efe2cf",
    activationBorderColor: "#050506",
    sequenceNumberColor: "#f7f6f2",
    stateBkg: "#f7f6f2",
    stateBorder: "#050506",
    compositeBackground: "#edebe6",
    specialStateColor: "#050506",
    transitionColor: "#050506",
    transitionLabelColor: "#050506",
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
