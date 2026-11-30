// Builds the site's content collection from the repository's own Markdown. Each source keeps reading well on GitHub:
// its first heading becomes the page title, its first paragraph the description, and git supplies the date it last
// changed. Everything this writes is generated and ignored by git.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PAGES, REPO } from "../pages.mjs";
import { apiPages } from "./api.mjs";

const SITE = join(import.meta.dirname, "..");
const ROOT = join(SITE, "..");
const CONTENT = join(SITE, "src/content/docs");

const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();

// A shallow clone dates every file to its one commit, so fetch the history first, and give no date rather than a
// wrong one when that is not possible.
let dated = true;
if (git("rev-parse", "--is-shallow-repository") === "true") {
  try {
    git("fetch", "--quiet", "--unshallow", "--filter=blob:none");
  } catch {
    dated = false;
    console.warn("sync: the clone is shallow and its history could not be fetched; pages carry no last-updated date.");
  }
}
const changedAt = (path) => (dated ? git("log", "-1", "--format=%cI", "--", path) || null : null);

const plain = (markdown) =>
  markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** The first paragraph, cut at a sentence so it fits a search result. */
function describe(body) {
  const paragraph = body.split(/\n\s*\n/).find((block) => block.trim() && !/^\s*(#|```|\||>|<!--|-|\d+\.)/.test(block)) ?? "";
  const text = plain(paragraph);
  if (text.length <= 200) return text;
  const sentences = text.match(/[^.!?]+[.!?]+(\s|$)/g) ?? [text];
  let out = "";
  for (const sentence of sentences) {
    if ((out + sentence).length > 200) break;
    out += sentence;
  }
  return (out || text.slice(0, 197).replace(/\s+\S*$/, "")).trim();
}

const yaml = (data) =>
  Object.entries(data)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}: ${k === "lastUpdated" ? v : JSON.stringify(v)}`)
    .join("\n");

function write(slug, data, body) {
  const file = join(CONTENT, `${slug || "index"}.md`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\n${yaml(data)}\n---\n\n${body.trim()}\n`);
}

rmSync(CONTENT, { recursive: true, force: true });
mkdirSync(CONTENT, { recursive: true });

for (const page of PAGES.filter((p) => p.source)) {
  const text = readFileSync(join(ROOT, page.source), "utf8");
  const heading = /^# (.+)$/m.exec(text);
  if (!heading) throw new Error(`${page.source} has no # heading to take the title from.`);
  const body = text.slice(heading.index + heading[0].length);
  write(page.slug, {
    title: plain(heading[1]),
    description: page.description ?? describe(body),
    kind: page.kind,
    source: page.source,
    editUrl: `${REPO}/edit/main/${page.source}`,
    lastUpdated: changedAt(page.source),
    sidebar: page.label ? { label: page.label } : undefined,
  }, body);
}

for (const { slug, data, body } of apiPages(join(ROOT, "docs/openapi.json"))) {
  write(slug, { ...data, kind: "Reference", source: "src/openapi.ts", editUrl: `${REPO}/edit/main/src/openapi.ts`, lastUpdated: changedAt("src/openapi.ts") }, body);
}

// Pages that exist only on the site: the home page and the 404.
for (const name of readdirSync(join(SITE, "pages"))) cpSync(join(SITE, "pages", name), join(CONTENT, name));

const fonts = join(SITE, "public/fonts");
rmSync(fonts, { recursive: true, force: true });
cpSync(join(ROOT, "web/fonts"), fonts, { recursive: true });

if (!existsSync(join(CONTENT, "index.mdx"))) throw new Error("The home page (pages/index.mdx) is missing.");
console.log(`sync: ${PAGES.length} pages from the repository, fonts from web/fonts.`);
