// Counts the copy offenders the public copy standard bans, in the prose of every page the site renders, the site's own
// pages and components, and the API reference generated from docs/openapi.json (code blocks, inline code, links'
// targets, markup and HTML comments are left out). Errors fail the check; warnings are words that are fine in context,
// such as "not audited", and are listed for a person to read.
//
//   node scripts/check-copy.mjs            errors exit 1; warnings print
//   node scripts/check-copy.mjs --counts   one line per page with its counts
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PAGES } from "../pages.mjs";
import { apiPages } from "./api.mjs";

const SITE = join(import.meta.dirname, "..");
const ROOT = join(SITE, "..");

const ERRORS = [
  ["em dash", /—/g],
  ["not X, but Y", /\bnot\b[^.;:\n]{1,80},\s*but\b/gi],
  ["it isn't A, it's B", /\b(isn't|is not|aren't|are not)\b[^.;:\n]{1,60},\s*(it's|it is|they're|they are)\b/gi],
  ["throat-clearing", /\b(it'?s worth noting|it is worth noting|it'?s important to (note|understand)|let'?s be clear|simply put|in essence|needless to say)\b/gi],
  ["ceremony word", /\b(delve|delves|delving|landscape|realm|tapestry|journey|unlock|unlocks|leverage|leverages|empower|empowers|seamless|seamlessly|robust|elevate|elevates|harness|harnesses|navigate|navigates)\b/gi],
  ["announcement voice", /\b(we'?re excited|we are excited|proud to|today marks|thrilled to)\b/gi],
  ["superlative", /\b(best-in-class|world-class|cutting-edge|state-of-the-art|revolutionary|game-changing|next-generation|unparalleled|blazing)\b/gi],
  ["bare claim", /\b(trustless|enterprise-grade|institutional-grade|production-ready|risk-free|bank-grade|military-grade)\b/gi],
  ["internal vocabulary", /\b(wip|canary|feature flag|rollout|cutover|backfill|sprint|epic|workstream)\b/gi],
  ["timing promise", /\b(coming soon|soon available|later this (year|quarter|month)|in the coming (weeks|months))\b/gi],
  ["emoji", /(?![©®™])\p{Extended_Pictographic}/gu],
];
const WARNINGS = [["claim to read in context", /\b(secure|securely|guaranteed?|verified|audited|safe|independent|Secure|Guaranteed|Verified|Audited|Independent)\b/g]];

/** The words of an .astro or .mdx file: no frontmatter, imports, scripts, styles, tags or expressions. */
/** Applies `pattern` until nothing more matches, so a removal cannot leave a new match behind. */
const strip = (text, pattern, by = "") => {
  for (let before = ""; before !== text; ) [before, text] = [text, text.replace(pattern, by)];
  return text;
};

const markup = (text) =>
  strip(strip(text.replace(/^---\n[\s\S]*?\n---\n/, "").replace(/^import .*$/gm, ""), /<(script|style)\b[\s\S]*?<\/\1>/g), /<[^>]*>/g, " ")
    .replace(/[<>]/g, " ")
    .replace(/\{[^{}]*\}/g, " ");

function prose(markdown) {
  return markdown
    .replace(/^(```|~~~)[\s\S]*?^\1/gm, "")
    .replace(/<!--[\s\S]*?(-->|$)/g, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/https?:\/\/\S+/g, "");
}

const own = (dir, ext) => readdirSync(join(SITE, dir)).filter((f) => ext.test(f)).map((f) => `docs-site/${dir}/${f}`);
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const sources = [
  ...PAGES.filter((p) => p.source).map((p) => ({ name: p.source, text: read(p.source) })),
  ...own("pages", /\.mdx?$/).map((name) => ({ name, text: markup(read(name)) })),
  ...own("src/components", /\.astro$/).map((name) => ({ name, text: markup(read(name)) })),
  ...apiPages(join(ROOT, "docs/openapi.json")).map((p) => ({ name: `the generated /${p.slug}/`, text: p.body.replace(/<[^>]*>|&#\d+;/g, " ") })),
];

const counts = process.argv.includes("--counts");
let errors = 0;
for (const page of sources) {
  const text = prose(page.text);
  const lines = text.split("\n");
  const found = { errors: [], warnings: [] };
  for (const [kind, list] of [["errors", ERRORS], ["warnings", WARNINGS]]) {
    for (const [name, pattern] of list) {
      lines.forEach((line, i) => {
        for (const m of line.matchAll(pattern)) found[kind].push(`${page.name}:${i + 1}: ${name}: "${m[0]}"`);
      });
    }
  }
  errors += found.errors.length;
  if (counts) console.log(`${page.name}: ${found.errors.length} errors, ${found.warnings.length} to read`);
  else {
    for (const line of found.errors) console.log(`error ${line}`);
    for (const line of found.warnings) console.log(`read  ${line}`);
  }
}
console.log(errors ? `\n${errors} copy errors.` : "check-copy: no copy errors.");
process.exit(errors ? 1 : 0);
