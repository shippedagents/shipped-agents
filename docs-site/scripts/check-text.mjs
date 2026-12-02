// Checks that every built page keeps two things its Markdown writes and a renderer can quietly change:
//
// - each placeholder, such as <agentId> or <unix seconds>, is on the page as text, as often as the Markdown has it, so
//   a signed message's format or a command's argument never loses a part;
// - no em dash appears that the Markdown did not write, so a flag like --desk in prose stays two hyphens to copy.
//
// It reads the content collection scripts/sync.mjs writes (every page, the API reference included) against dist/. The
// build runs it after check-site.
//
//   node scripts/check-text.mjs        exit 1 on any problem
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fromHtml } from "hast-util-from-html";

const SITE = join(import.meta.dirname, "..");
const CONTENT = join(SITE, "src/content/docs");
const DIST = join(SITE, "dist");
if (!existsSync(DIST) || !existsSync(CONTENT)) {
  console.log("check-text: there is no dist/ or no content collection; build the site first (npm run build).");
  process.exit(1);
}

const VOID = new Set(["br", "hr", "img", "wbr"]);
const TAG = /<([a-z][\w-]*)(?:\s+[a-z_:][\w.:-]*)*\s*>/gi;

/** The placeholders a page's Markdown writes: tags with no attribute values that nothing on the page closes. */
function placeholders(markdown) {
  const text = markdown.replace(/^```mermaid\n[\s\S]*?^```/gm, "");
  const lower = text.toLowerCase();
  return [...text.matchAll(TAG)].map((m) => [m[0], m[1].toLowerCase()]).filter(([, name]) => !VOID.has(name) && !lower.includes(`</${name}>`)).map(([tag]) => tag);
}

const textOf = (node) => (node.type === "text" ? node.value : (node.children ?? []).map(textOf).join(""));

function content(node) {
  if (node.type === "element" && (node.properties.className ?? []).includes("sl-markdown-content")) return node;
  for (const child of node.children ?? []) {
    const found = content(child);
    if (found) return found;
  }
  return null;
}

const times = (text, part) => text.split(part).length - 1;
const often = (n) => `${n} ${n === 1 ? "time" : "times"}`;

const sources = [];
(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/\.mdx?$/.test(entry.name)) sources.push(path);
  }
})(CONTENT);

const problems = [];
let kept = 0;
for (const source of sources) {
  const slug = relative(CONTENT, source).replace(/\.mdx?$/, "").replace(/^index$/, "");
  // Astro writes the 404 page as 404.html, and every other page as a folder's index.html.
  const page = [join(DIST, slug, "index.html"), join(DIST, `${slug}.html`)].find((file) => existsSync(file));
  const name = `/${slug}${slug ? "/" : ""}`;
  if (!page) {
    problems.push(`${name}: not built`);
    continue;
  }
  const markdown = readFileSync(source, "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
  const main = content(fromHtml(readFileSync(page, "utf8")));
  if (!main) {
    problems.push(`${name}: the page has no .sl-markdown-content to check`);
    continue;
  }
  const text = textOf(main);
  for (const tag of new Set(placeholders(markdown))) {
    const wanted = times(markdown, tag);
    const shown = times(text, tag);
    if (shown < wanted) problems.push(`${name}: ${tag} is written ${often(wanted)} and shown ${often(shown)}`);
    else kept += wanted;
  }
  const dashes = times(text, "—") - times(markdown, "—");
  if (dashes > 0) problems.push(`${name}: ${dashes} em ${dashes === 1 ? "dash" : "dashes"} the Markdown does not write, such as a -- turned into one`);
}

if (problems.length) {
  console.log(problems.join("\n"));
  console.log(`\n${problems.length} problems in ${sources.length} pages.`);
  process.exit(1);
}
console.log(`check-text: ${sources.length} pages; ${kept} placeholders shown as written, and no em dash the Markdown does not write.`);
