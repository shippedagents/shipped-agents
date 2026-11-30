// Moves every inline script, <style> element and style attribute out of the built pages into files, so the site
// runs under a Content-Security-Policy with no 'unsafe-inline' and no hashes: script-src 'self' and style-src 'self'.
// Runs after `astro build`. Each moved file is named by its content's hash, so a page that does not change keeps
// its URLs.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fromHtml } from "hast-util-from-html";
import { toHtml } from "hast-util-to-html";

const DIST = join(import.meta.dirname, "..", "dist");
const OUT = join(DIST, "_astro", "inline");
const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 12);

mkdirSync(OUT, { recursive: true });
const written = new Set();
function file(text, ext) {
  const name = `${hash(text)}.${ext}`;
  if (!written.has(name)) writeFileSync(join(OUT, name), text);
  written.add(name);
  return `/_astro/inline/${name}`;
}

/** A style attribute as a class whose declarations win over the stylesheets, as the attribute did. */
const rules = new Map();
function classFor(style) {
  const name = `s-${hash(style)}`;
  const body = style
    .split(";")
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => (/!important$/.test(d) ? d : `${d} !important`))
    .join(";");
  rules.set(name, `.${name}{${body}}`);
  return name;
}

function walk(node, visit, parent = null) {
  visit(node, parent);
  for (const child of node.children ?? []) walk(child, visit, node);
  if (node.content) walk(node.content, visit, node);
}

const pages = [];
(function find(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) find(path);
    else if (entry.name.endsWith(".html")) pages.push(path);
  }
})(DIST);

let scripts = 0;
let styles = 0;
let attributes = 0;
const done = [];
for (const page of pages) {
  const tree = fromHtml(readFileSync(page, "utf8"));
  const sheets = [];
  walk(tree, (node, parent) => {
    if (node.type !== "element") return;
    const p = node.properties;
    if (node.tagName === "script" && !p.src && !/json/.test(String(p.type ?? ""))) {
      const code = node.children.map((c) => c.value ?? "").join("");
      p.src = file(code, "js");
      node.children = [];
      scripts++;
    }
    if (node.tagName === "style") {
      sheets.push(node.children.map((c) => c.value ?? "").join(""));
      parent.children = parent.children.filter((c) => c !== node);
      styles++;
    }
    // Code, tables and diagrams scroll sideways on a narrow screen, so each can take keyboard focus to be scrolled.
    if (node.tagName === "pre" || node.tagName === "table" || (node.tagName === "figure" && String(p.className ?? "").includes("sa-diagram"))) p.tabIndex = 0;
    if (p.style !== undefined) {
      const name = classFor(String(p.style));
      p.className = [...(p.className ?? []), name];
      delete p.style;
      attributes++;
    }
    for (const key of Object.keys(p)) {
      if (/^on[a-z]/i.test(key)) throw new Error(`${relative(DIST, page)} has an inline event handler (${key}); the policy would block it.`);
    }
  });
  const head = tree.children.find((n) => n.tagName === "html")?.children.find((n) => n.tagName === "head");
  if (sheets.length) head.children.push({ type: "element", tagName: "link", properties: { rel: ["stylesheet"], href: file(sheets.join("\n"), "css") }, children: [] });
  done.push({ page, tree, head });
}

// One stylesheet holds every page's moved style attributes; it is named by its content like every other asset.
const attributesCss = file([...rules.values()].sort().join("\n"), "css");
for (const { page, tree, head } of done) {
  head.children.push({ type: "element", tagName: "link", properties: { rel: ["stylesheet"], href: attributesCss }, children: [] });
  writeFileSync(page, `<!DOCTYPE html>${toHtml(tree.children.find((n) => n.tagName === "html") ?? tree, { allowDangerousHtml: true })}`);
}
console.log(`csp: ${pages.length} pages; moved ${scripts} scripts, ${styles} style elements and ${attributes} style attributes into files.`);
