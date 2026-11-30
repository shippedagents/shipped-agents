// Builds the site's content collection from the repository's own Markdown. Each source keeps reading well on GitHub:
// its first heading becomes the page title, its first sentence the description, and git supplies the date it last
// changed. Everything this writes is generated and ignored by git.
//
// Every page carries a last-updated date, so the build needs the repository's history. A shallow clone fetches it
// first, from its own remote or else from the public repository. Without history the build stops, unless
// SA_DOCS_DATES=off asks for a site without dates.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PAGES, REPO, SLUG_OF } from "../pages.mjs";
import { apiPages } from "./api.mjs";

const SITE = join(import.meta.dirname, "..");
const ROOT = join(SITE, "..");
const CONTENT = join(SITE, "src/content/docs");
const PUBLIC_REPO = `${REPO}.git`;

const DATES = process.env.SA_DOCS_DATES || "required";
if (!["required", "off"].includes(DATES)) throw new Error(`sync: SA_DOCS_DATES is "${DATES}"; use "required" (the default) or "off".`);

// A failed build leaves no site behind, so nothing can check or publish the previous one by mistake.
rmSync(join(SITE, "dist"), { recursive: true, force: true });

const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const succeeds = (...args) => {
  try {
    git(...args);
    return true;
  } catch {
    return false;
  }
};
const shallow = () => git("rev-parse", "--is-shallow-repository") === "true";

/** A commit the public repository does not have (a local or fork commit) keeps its shallow mark after the fetch, even
 *  once its parents have arrived; git drops the mark itself for commits the remote knows. */
function joinFetchedHistory() {
  const file = join(ROOT, git("rev-parse", "--git-path", "shallow"));
  const cut = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const parents = (commit) => git("cat-file", "commit", commit).split("\n").filter((l) => l.startsWith("parent ")).map((l) => l.slice(7));
  const still = cut.filter((commit) => !parents(commit).every((p) => succeeds("cat-file", "-e", `${p}^{commit}`)));
  if (still.length) writeFileSync(file, `${still.join("\n")}\n`);
  else rmSync(file);
}

function history() {
  if (DATES === "off") {
    console.log("sync: SA_DOCS_DATES=off, so no page carries a last-updated date.");
    return false;
  }
  if (!succeeds("rev-parse", "--git-dir")) {
    throw new Error(
      "sync: the repository is not a git clone here (no .git, or no git), and each page's last-updated date comes from its history. Build from a clone, or set SA_DOCS_DATES=off to build without dates.",
    );
  }
  if (!shallow()) return true;
  // A shallow clone would date every page to its one commit. A host's clone may not be able to fetch from the remote
  // it was cloned from, so the public repository is the fallback.
  for (const from of ["origin", PUBLIC_REPO]) {
    if (!succeeds("fetch", "--quiet", "--unshallow", from)) continue;
    if (shallow()) joinFetchedHistory();
    if (!shallow()) {
      console.log(`sync: the clone was shallow; fetched its history from ${from === "origin" ? "origin" : PUBLIC_REPO}.`);
      return true;
    }
  }
  throw new Error(
    `sync: the clone is shallow and its history could not be fetched from origin or from ${PUBLIC_REPO}, so the pages' last-updated dates cannot be read. Fetch it (git fetch --unshallow), build from a full clone, or set SA_DOCS_DATES=off to build without dates.`,
  );
}

const dated = history();
const changedAt = (path) => {
  if (!dated) return null;
  const date = git("log", "-1", "--format=%cI", "--", path);
  if (!date) console.log(`sync: ${path} has no commit yet, so its page has no last-updated date.`);
  return date || null;
};

// A page under docs/ that pages.mjs does not list would build, and links to it would send readers to GitHub.
const UNLISTED = new Set(["docs/README.md", "docs/api.md"]);
const listed = new Set(PAGES.map((p) => p.source));
const missing = [];
(function walk(dir) {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(path);
    else if (path.endsWith(".md") && !listed.has(path) && !UNLISTED.has(path)) missing.push(path);
  }
})("docs");
if (missing.length) throw new Error(`sync: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not in docs-site/pages.mjs. Give each page its address and sidebar place there.`);
for (const path of UNLISTED) if (!SLUG_OF.has(path)) throw new Error(`sync: ${path} has no address in docs-site/pages.mjs.`);

/** Applies `pattern` until nothing more matches, so a removal cannot leave a new match behind. */
const strip = (text, pattern, by = "") => {
  for (let before = ""; before !== text; ) [before, text] = [text, text.replace(pattern, by)];
  return text;
};

const plain = (markdown) =>
  strip(markdown.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1"), /<[^>]*>/g)
    .replace(/[<>]/g, "")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const firstParagraph = (body) => plain(body.split(/\n\s*\n/).find((block) => block.trim() && !/^\s*(#|```|~~~|\||>|<|!\[|-|\*|\d+\.)/.test(block)) ?? "");

/** Whole sentences: a stop, then a space and a capital, digit or opening mark. A dot inside a word, a file name or a
 *  version, never ends one, and neither does "e.g." or "i.e.". */
const sentences = (text) => text.split(/(?<=(?<!\b(?:e\.g|i\.e))[.!?]["')\]]?)\s+(?=[A-Z0-9"'(\[@/])/);

/** The first paragraph's opening sentences, as many as fit in 200 characters, and at least the first one whole. */
function describe(body) {
  let out = "";
  for (const sentence of sentences(firstParagraph(body))) {
    if (out && (out + " " + sentence).length > 200) break;
    out = out ? `${out} ${sentence}` : sentence;
  }
  return out;
}

/** Why a description would read badly in a search result or a link preview, or null. */
function badDescription(text, paragraph) {
  if (!text) return "it is empty";
  if (text.length < 20) return `"${text}" is too short to say what the page is`;
  if (!/[.!?]["')\]]?$/.test(text)) return `"${text}" does not end a sentence`;
  if (paragraph !== undefined && !paragraph.startsWith(text)) return `"${text}" is not the start of the page's first paragraph`;
  if (paragraph === undefined && !/^[A-Z0-9"'(]/.test(text)) return `"${text}" does not start a sentence`;
  return null;
}

const bad = [];
const check = (where, description, paragraph) => {
  const why = badDescription(description, paragraph);
  if (why) bad.push(`${where}: ${why}`);
};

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
  const description = page.description ?? describe(body);
  check(page.source, description, page.description ? undefined : firstParagraph(body));
  write(page.slug, {
    title: plain(heading[1]),
    description,
    kind: page.kind,
    source: page.source,
    editUrl: `${REPO}/edit/main/${page.source}`,
    lastUpdated: changedAt(page.source),
    sidebar: page.label ? { label: page.label } : undefined,
  }, body);
}

const apiDate = changedAt("src/openapi.ts");
for (const { slug, data, body } of apiPages(join(ROOT, "docs/openapi.json"))) {
  const description = data.description ?? describe(body);
  check(`the generated page /${slug}/`, description, firstParagraph(body));
  write(slug, { ...data, description, kind: "Reference", source: "src/openapi.ts", editUrl: `${REPO}/edit/main/src/openapi.ts`, lastUpdated: apiDate }, body);
}

// Pages that exist only on the site: the home page and the 404.
for (const name of readdirSync(join(SITE, "pages"))) {
  const text = readFileSync(join(SITE, "pages", name), "utf8");
  check(`docs-site/pages/${name}`, /^description: (.+)$/m.exec(text)?.[1].trim());
  cpSync(join(SITE, "pages", name), join(CONTENT, name));
}

if (bad.length) throw new Error(`sync: ${bad.length === 1 ? "a page description reads" : `${bad.length} page descriptions read`} badly:\n  ${bad.join("\n  ")}\nRewrite the page's first sentence, or give the page a description in docs-site/pages.mjs.`);

const fonts = join(SITE, "public/fonts");
rmSync(fonts, { recursive: true, force: true });
cpSync(join(ROOT, "web/fonts"), fonts, { recursive: true });

if (!existsSync(join(CONTENT, "index.mdx"))) throw new Error("The home page (pages/index.mdx) is missing.");
console.log(`sync: ${PAGES.length} pages from the repository${dated ? ", dated from git" : ""}, fonts from web/fonts.`);
