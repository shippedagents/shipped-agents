// Counts the copy offenders the public copy standard bans, in the prose of every page the site renders (code blocks,
// inline code, links' targets and HTML comments are left out). Errors fail the check; warnings are words that are fine
// in context, such as "not audited", and are listed for a person to read.
//
//   node scripts/check-copy.mjs            errors exit 1; warnings print
//   node scripts/check-copy.mjs --counts   one line per page with its counts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PAGES } from "../pages.mjs";

const ROOT = join(import.meta.dirname, "..", "..");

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
  ["emoji", /\p{Extended_Pictographic}/gu],
];
const WARNINGS = [["claim to read in context", /\b(secure|securely|guaranteed?|verified|audited|safe|independent|Secure|Guaranteed|Verified|Audited|Independent)\b/g]];

function prose(markdown) {
  return markdown
    .replace(/^(```|~~~)[\s\S]*?^\1/gm, "")
    .replace(/<!--[\s\S]*?(-->|$)/g, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/https?:\/\/\S+/g, "");
}

const counts = process.argv.includes("--counts");
let errors = 0;
for (const page of PAGES.filter((p) => p.source)) {
  const text = prose(readFileSync(join(ROOT, page.source), "utf8"));
  const lines = text.split("\n");
  const found = { errors: [], warnings: [] };
  for (const [kind, list] of [["errors", ERRORS], ["warnings", WARNINGS]]) {
    for (const [name, pattern] of list) {
      lines.forEach((line, i) => {
        for (const m of line.matchAll(pattern)) found[kind].push(`${page.source}:${i + 1}: ${name}: "${m[0]}"`);
      });
    }
  }
  errors += found.errors.length;
  if (counts) console.log(`${page.source}: ${found.errors.length} errors, ${found.warnings.length} to read`);
  else {
    for (const line of found.errors) console.log(`error ${line}`);
    for (const line of found.warnings) console.log(`read  ${line}`);
  }
}
console.log(errors ? `\n${errors} copy errors.` : "check-copy: no copy errors.");
process.exit(errors ? 1 : 0);
