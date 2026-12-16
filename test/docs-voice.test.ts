import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DRY_RUN } from "../src/jobs-mcp.ts";
import { LAPSE_RULE } from "../src/store.ts";

const DOCS = join(import.meta.dirname, "..", "docs");
const pages = (readdirSync(DOCS, { recursive: true, encoding: "utf8" }) as string[]).filter((f) => f.endsWith(".md")).map((f) => join(DOCS, f));

/** A page's own words: no code, and no message it quotes from the desk or a client, which keep theirs. */
const prose = (markdown: string) =>
  markdown
    .replace(/^```[\s\S]*?^```/gm, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/"[^"\n]*"|“[^”\n]*”/g, "");

test("a page says once that nothing was charged, and states no stock sentence the docs keep in one place", () => {
  const repeated: string[] = [];
  for (const page of pages) {
    const name = relative(DOCS, page);
    // The error reference lists every refusal's own message, each of which keeps what it tells its reader.
    if (name === join("reference", "errors.md")) continue;
    const text = prose(readFileSync(page, "utf8"));
    const charged = text.match(/nothing (was|is) charged/gi)?.length ?? 0;
    if (charged > 1) repeated.push(`${name}: "nothing was charged" ${charged} times`);
    if (/not the user's approval/i.test(text)) repeated.push(`${name}: "not the user's approval"`);
    if (/needs updating/i.test(readFileSync(page, "utf8"))) repeated.push(`${name}: "needs updating"`);
    if (/only from your own configuration/i.test(text) && name !== join("reference", "authentication.md")) repeated.push(`${name}: where to take publicUrl from, said again`);
  }
  assert.deepEqual(repeated, []);
});

test("every page that states the limit on a wallet's jobs says which jobs count in the code's words", () => {
  const stating = ["hiring.md", "hire/job.md", "hire/review.md", "hire/troubleshooting.md", "concepts/bond-registry.md", "reference/errors.md"];
  const missing = stating.filter((name) => !readFileSync(join(DOCS, name), "utf8").replace(/\s+/g, " ").includes(LAPSE_RULE));
  assert.deepEqual(missing, []);
  const naming = pages.filter((page) => /not_taking_work/.test(readFileSync(page, "utf8"))).map((page) => relative(DOCS, page));
  assert.deepEqual(naming.filter((name) => !stating.includes(name) && !/^(api\.md|openapi\.json|reference\/(cli|library)\.md)$/.test(name)), [], "a page that names the refusal is one of them");
});

test("entry pages explain pre-release status and access", () => {
  const entry = ["hiring.md", "how-a-hire-works.md", "ways-to-buy.md", "overview.md", "status.md", "hire/job.md", "hire/run.md", "hire/seat.md", "products/list.md", "verify.md"];
  const late = entry.filter((name) => !readFileSync(join(DOCS, name), "utf8").slice(0, 900).includes("pre-release"));
  assert.deepEqual(late, [], "in its first screen");
  assert.match(readFileSync(join(DOCS, "hiring.md"), "utf8"), /^# Before you hire\n\nShipped Agents is in pre-release\. \[Open the desk\]\(https:\/\/desk\.shippedagents\.com\/hire\) to check availability\./, "and the hiring guide before anything else");
});

test("what readers see describes the product, not how the repository got here", () => {
  const history = /\b(your change|code under test|before this change|built before this change)\b/i;
  const found = [...pages, join(DOCS, "..", "CHANGELOG.md"), join(DOCS, "..", "README.md")].filter((page) => history.test(readFileSync(page, "utf8"))).map((page) => relative(DOCS, page));
  assert.deepEqual(found, []);
});

test("the reports page says once whose the checks of a run's report are, and calls the desk's check nothing it is not", () => {
  const own = "Both checks are the desk's own. They compare the report with its record; they are not a review by anyone outside the desk.";
  const page = readFileSync(join(DOCS, "hire", "reports.md"), "utf8").replace(/\s+/g, " ");
  assert.equal(page.split(own).length - 1, 1);
  const section = page.slice(page.indexOf("## A run's findings report"), page.indexOf("## Reports from a development desk"));
  assert.ok(section.includes(own), "in the section on a run's findings report");
  assert.doesNotMatch(section.replace(own, ""), /\b(review|reviews|reviewed|reviewer|independent|independently|verified|verifies|verify)\b/i);
});

test("the jobs MCP reference states the dry run its write tools share once", () => {
  assert.equal(readFileSync(join(DOCS, "reference", "jobs-mcp.md"), "utf8").split(DRY_RUN).length - 1, 1);
});

test("each row of the troubleshooting page gives a cause and an action a reader takes in at a glance", () => {
  const rows = readFileSync(join(DOCS, "hire", "troubleshooting.md"), "utf8").split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| ---"));
  const long = rows.flatMap((row) => row.split(" | ").slice(1).filter((cell) => cell.split(/\s+/).length > 80).map((cell) => cell.slice(0, 60)));
  assert.deepEqual(long, []);
});

test("the README's first screen says what is live today and what is not, and where its anvil comes from", () => {
  const readme = readFileSync(join(DOCS, "..", "README.md"), "utf8");
  const first = readme.slice(0, readme.indexOf("## How it works"));
  for (const said of ["Agent 26970", "on Robinhood Chain", "Verify its hardware evidence", "app.shippedagents.com", "Open the desk", "request access", "The desk is the server a client talks to"]) assert.ok(first.includes(said), said);
  const quickstart = readme.slice(readme.indexOf("### Run a development desk"));
  assert.ok(quickstart.indexOf("exists once you have downloaded anvil 1.5.1") < quickstart.indexOf("export ANVIL_BIN="), "the path is explained before it is used");
});
