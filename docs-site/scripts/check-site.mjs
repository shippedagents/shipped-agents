// Checks the built site in dist/ the way a strict browser would load it:
//
// - every link, script, stylesheet and image on the site points at a file the build produced, and every #anchor at an
//   element that exists on the target page;
// - nothing loads from another origin (scripts, styles, fonts, images, frames, CSS url()), so the site makes no
//   third-party request;
// - no inline script, <style> element, style attribute or event handler is left, so the content security policy can
//   forbid them all;
// - every section id a page lists in pages.mjs as `anchors` is on the built page, since links to the app's former
//   docs pages are redirected there with those fragments;
// - the build has exactly the pages pages.mjs and the API reference make, so a failed build's leftovers or an empty
//   dist/ cannot pass.
//
// The build runs it last, so a site it rejects is never published. It needs only the production dependencies.
//
//   node scripts/check-site.mjs        exit 1 on any problem
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fromHtml } from "hast-util-from-html";
import { PAGES } from "../pages.mjs";
import { TAGS } from "./api.mjs";

const DIST = join(import.meta.dirname, "..", "dist");
if (!existsSync(DIST)) {
  console.log("check-site: there is no dist/; build the site first (npm run build).");
  process.exit(1);
}
const SITE = "https://docs.shippedagents.com";
const own = (url) => {
  try {
    return new URL(url, SITE).origin === SITE;
  } catch {
    return false;
  }
};
const problems = [];
const say = (file, message) => problems.push(`${relative(DIST, file)}: ${message}`);

const files = [];
(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else files.push(path);
  }
})(DIST);

function walkTree(node, visit) {
  visit(node);
  for (const child of node.children ?? []) walkTree(child, visit);
  if (node.content) walkTree(node.content, visit);
}

const pages = new Map();
for (const file of files.filter((f) => f.endsWith(".html"))) {
  const tree = fromHtml(readFileSync(file, "utf8"));
  const ids = new Set();
  const refs = [];
  walkTree(tree, (node) => {
    if (node.type !== "element") return;
    const p = node.properties;
    if (p.id) ids.add(String(p.id));
    if (node.tagName === "a" && p.name) ids.add(String(p.name));
    if (node.tagName === "script" && !p.src && !/json/.test(String(p.type ?? "")) && node.children.length) say(file, "an inline script");
    if (node.tagName === "style") say(file, "a <style> element");
    if (p.style !== undefined) say(file, `a style attribute on <${node.tagName}>`);
    for (const key of Object.keys(p)) if (/^on[a-z]/i.test(key)) say(file, `an inline event handler (${key})`);
    if (node.tagName === "iframe" || node.tagName === "object" || node.tagName === "embed") say(file, `a <${node.tagName}>`);
    const loads = { script: "src", img: "src", source: "src", video: "src", audio: "src" }[node.tagName];
    if (loads && p[loads]) refs.push({ url: String(p[loads]), loads: true });
    // The 404 page names /404/ as its own address, which no visitor reaches; every other canonical has to exist.
    const canonical = (p.rel ?? []).includes("canonical");
    if (node.tagName === "link" && p.href && !(canonical && file.endsWith("404.html"))) refs.push({ url: String(p.href), loads: !["canonical", "alternate", "me"].some((r) => (p.rel ?? []).includes(r)) });
    if (node.tagName === "a" && p.href) refs.push({ url: String(p.href), loads: false });
  });
  pages.set(file, { ids, refs });
}

/** The file a same-site path is served from, or null. */
function target(path) {
  const clean = decodeURIComponent(path.split("#")[0].split("?")[0]);
  const file = join(DIST, clean);
  if (existsSync(file) && statSync(file).isFile()) return file;
  if (existsSync(join(file, "index.html"))) return join(file, "index.html");
  return null;
}

for (const [file, { refs }] of pages) {
  for (const { url, loads } of refs) {
    if (/^(mailto|tel):/.test(url)) continue;
    const absolute = /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//");
    if (absolute && !own(url)) {
      if (loads) say(file, `loads ${url} from another origin`);
      continue;
    }
    const path = absolute ? (({ pathname, hash }) => pathname + hash)(new URL(url, SITE)) : url.startsWith("#") ? `/${relative(DIST, file).replace(/index\.html$/, "")}${url}` : url.startsWith("/") ? url : `/${join(relative(DIST, file), "..", url)}`;
    const found = target(path);
    if (!found) {
      say(file, `links to ${url}, which the build does not have`);
      continue;
    }
    const anchor = url.includes("#") ? decodeURIComponent(url.split("#")[1]) : "";
    if (anchor && anchor !== "_top" && found.endsWith(".html") && !pages.get(found)?.ids.has(anchor)) say(file, `links to ${url}, and that page has no #${anchor}`);
  }
}

for (const file of files.filter((f) => f.endsWith(".css"))) {
  for (const m of readFileSync(file, "utf8").matchAll(/url\(\s*["']?([^"')]+)/g)) {
    if (/^(https?:)?\/\//.test(m[1]) && !own(m[1])) say(file, `loads ${m[1]} from another origin`);
  }
}

for (const page of PAGES.filter((p) => p.anchors)) {
  const file = join(DIST, page.slug, "index.html");
  const ids = pages.get(file)?.ids;
  if (!ids) problems.push(`${page.slug}/: the page is missing.`);
  else for (const id of page.anchors) if (!ids.has(id)) problems.push(`${page.slug}/index.html: no #${id}, which links to the app's former docs arrive with.`);
}
const expected = PAGES.filter((p) => p.source).length + 1 + TAGS.length + 2;
if (pages.size !== expected) problems.push(`dist/ has ${pages.size} pages and the site has ${expected} (pages.mjs, the API reference, the home page and the 404). Build again.`);

const expires = /^Expires: (.+)$/m.exec(readFileSync(join(DIST, ".well-known", "security.txt"), "utf8"))?.[1];
if (!expires || Date.parse(expires) - Date.now() < 30 * 86_400_000) problems.push(".well-known/security.txt: Expires is missing or less than 30 days away; move it a year ahead.");

if (problems.length) {
  console.log(problems.join("\n"));
  console.log(`\n${problems.length} problems in ${pages.size} pages.`);
  process.exit(1);
}
const kept = PAGES.reduce((n, p) => n + (p.anchors?.length ?? 0), 0);
console.log(`check-site: ${pages.size} pages; every link, anchor and asset resolves, the ${kept} section ids old links arrive with exist, nothing loads from another origin, nothing inline.`);
