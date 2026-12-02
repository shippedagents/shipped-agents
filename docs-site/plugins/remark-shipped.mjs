// Turns the repository's GitHub-flavoured Markdown into site pages without changing how it reads on GitHub:
//
// - relative links: to a page on the site when the target is one, otherwise to the file on GitHub; a link to a page
//   under docs/ that the site does not list fails the build;
// - ```mermaid blocks: the SVG rendered ahead of time by scripts/diagrams.mjs (the build fails if one is missing);
// - <!-- tabs --> ... <!-- /tabs -->: the #### headings between the markers become tabs, labelled by their tab rather
//   than by a heading, so they stay out of the outline, the table of contents and search results;
// - > [!NOTE] and the other GitHub alerts: asides;
// - <a id="x"></a> on the line before a heading: the heading's id, for a section that keeps an address its title's slug
//   would not give it;
// - a heading that skips a level (#### under ##) is set one level below the heading before it;
// - the first paragraph: the page's lead, set under the title;
// - tables generated from the code (every table of the HTTP API pages, and those between <!-- generated:x --> markers):
//   weighed lightly in search, since they repeat words such as "required" in every row.
// - a placeholder in prose, such as <agentId> or <unix seconds>: kept as text, where Markdown would pass it on as an
//   unknown HTML tag that a browser shows as nothing.
//
// rehypeShipped then puts each table in a box that scrolls on its own when the table is wider than the page, and marks
// long unbroken code in a cell (an address, a hash) so it may wrap anywhere while short names stay whole. It also sets
// how search weighs a page: section headings at Pagefind's highest weight, and the page's main sections as a
// `sections` field that the site's ranking (astro.config.mjs) weighs like the title.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { visit } from "unist-util-visit";
import { REPO, SLUG_OF } from "../pages.mjs";
import { diagramFile } from "../scripts/diagram-key.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function resolveLink(url, source) {
  if (!url || SCHEME.test(url) || url.startsWith("#") || url.startsWith("/")) return url;
  const [path, hash] = url.split("#");
  const target = posix.normalize(posix.join(posix.dirname(source), decodeURIComponent(path)));
  const slug = SLUG_OF.get(target);
  const anchor = hash ? `#${hash}` : "";
  if (slug !== undefined) return `/${slug}${slug ? "/" : ""}${anchor}`;
  if (target.startsWith("docs/") && target.endsWith(".md")) throw new Error(`${source} links to ${url}, a page the site does not list. Add it to docs-site/pages.mjs.`);
  const file = join(ROOT, target);
  if (!existsSync(file)) throw new Error(`${source} links to ${url}, which is not in the repository.`);
  return `${REPO}/${statSync(file).isDirectory() ? "tree" : "blob"}/main/${target}${anchor}`;
}

const ALERTS = { NOTE: "Note", TIP: "Tip", IMPORTANT: "Important", WARNING: "Warning", CAUTION: "Caution" };

function alert(node) {
  const first = node.children[0];
  const text = first?.type === "paragraph" ? first.children[0] : null;
  const match = text?.type === "text" ? /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/.exec(text.value) : null;
  if (!match) return;
  text.value = text.value.slice(match[0].length);
  if (!text.value && first.children.length > 1 && first.children[1].type === "break") first.children.splice(0, 2);
  else if (!text.value) first.children.shift();
  if (first.children.length === 0) node.children.shift();
  const kind = match[1].toLowerCase();
  node.data = { hName: "aside", hProperties: { className: ["sa-aside", `sa-aside--${kind}`], ariaLabel: ALERTS[match[1]] } };
  node.children.unshift({ type: "paragraph", data: { hProperties: { className: ["sa-aside__title"] } }, children: [{ type: "text", value: ALERTS[match[1]] }] });
}

let groups = 0;

function tabs(tree) {
  const children = tree.children;
  for (let i = 0; i < children.length; i++) {
    if (children[i].type !== "html" || children[i].value.trim() !== "<!-- tabs -->") continue;
    const end = children.findIndex((n, j) => j > i && n.type === "html" && n.value.trim() === "<!-- /tabs -->");
    if (end < 0) throw new Error("A <!-- tabs --> block has no <!-- /tabs --> after it.");
    const inside = children.slice(i + 1, end);
    const panels = [];
    for (const node of inside) {
      if (node.type === "heading" && node.depth === 4) panels.push({ label: node.children.map((c) => c.value ?? "").join(""), nodes: [node] });
      else if (panels.length) panels.at(-1).nodes.push(node);
      else throw new Error("Content inside <!-- tabs --> comes before the first #### heading.");
    }
    const group = ++groups;
    const tablist = {
      type: "tablist",
      data: { hName: "div", hProperties: { className: ["sa-tablist"], role: "tablist", hidden: true } },
      children: panels.map((p, k) => ({
        type: "tab",
        data: { hName: "button", hProperties: { type: "button", role: "tab", id: `tab-${group}-${k}`, ariaControls: `panel-${group}-${k}`, ariaSelected: k === 0 ? "true" : "false", tabIndex: k === 0 ? 0 : -1, dataLabel: p.label } },
        children: [{ type: "text", value: p.label }],
      })),
    };
    const sections = panels.map((p, k) => {
      p.nodes[0] = { type: "paragraph", data: { hProperties: { className: ["sa-tabpanel__title"] } }, children: p.nodes[0].children };
      return { type: "tabpanel", data: { hName: "div", hProperties: { className: ["sa-tabpanel"], role: "tabpanel", id: `panel-${group}-${k}`, ariaLabelledby: `tab-${group}-${k}`, dataLabel: p.label, tabIndex: 0 } }, children: p.nodes };
    });
    children.splice(i, end - i + 1, { type: "tabs", data: { hName: "div", hProperties: { className: ["sa-tabs"], dataTabs: "" } }, children: [tablist, ...sections] });
  }
}

const ANCHOR = /^<a id="([\w-]+)"><\/a>$/;

function anchors(tree) {
  tree.children = tree.children.filter((node, i, all) => {
    const id = node.type === "html" && ANCHOR.exec(node.value.trim())?.[1];
    const next = all[i + 1];
    if (!id || next?.type !== "heading") return true;
    next.data = { ...next.data, hProperties: { ...next.data?.hProperties, id } };
    return false;
  });
}

function levels(tree) {
  let previous = 1;
  visit(tree, "heading", (node) => {
    node.depth = Math.min(node.depth, previous + 1);
    previous = node.depth;
  });
}

/**
 * A diagram wide enough that Mermaid's 14-unit labels show at 12 px or more; a narrower column scrolls it. The figure
 * is named by the drawing's title, so it has a name when it scrolls and takes keyboard focus.
 */
function figure(svg) {
  const width = Number(/viewBox="[-\d.]+ [-\d.]+ ([\d.]+)/.exec(svg)?.[1]);
  if (!width) throw new Error("A diagram drawing has no viewBox. Run npm run diagrams in docs-site.");
  const title = /<title id="([^"]+)"/.exec(svg)?.[1];
  return `<figure class="sa-diagram"${title ? ` aria-labelledby="${title}"` : ""} style="--sa-diagram-width: ${Math.ceil((width * 12) / 14)}px">${svg}</figure>`;
}

const VOID = new Set(["br", "hr", "img", "wbr"]);
const BARE_TAG = /^<([a-z][\w-]*)(?:\s+[a-z_:][\w.:-]*)*\s*>$/i;

/** An opening tag with no attribute values and nothing closing it in the same paragraph, cell or heading is a placeholder. */
function placeholders(tree) {
  visit(tree, "html", (node, index, parent) => {
    if (!parent || parent.type === "root") return;
    const name = BARE_TAG.exec(node.value)?.[1].toLowerCase();
    if (!name || VOID.has(name)) return;
    if (parent.children.slice(index + 1).some((n) => n.type === "html" && n.value.trim().toLowerCase() === `</${name}>`)) return;
    parent.children[index] = { type: "text", value: node.value };
  });
}

const LIGHT = "0.1";

function generatedTables(tree, source) {
  let generated = source === "src/openapi.ts";
  for (const node of tree.children) {
    const marker = node.type === "html" ? /^<!-- (\/?)generated:[\w-]+ -->$/.exec(node.value.trim()) : null;
    if (marker) generated = !marker[1];
    else if (generated && node.type === "table") node.data = { ...node.data, hProperties: { ...node.data?.hProperties, dataPagefindWeight: LIGHT } };
  }
}

export default function remarkShipped() {
  return (tree, file) => {
    placeholders(tree);
    const source = file.data.astro?.frontmatter?.source;
    if (!source) return;
    groups = 0;
    visit(tree, (node) => {
      if ((node.type === "link" || node.type === "definition") && node.url) node.url = resolveLink(node.url, source);
      if (node.type === "blockquote") alert(node);
    });
    visit(tree, "code", (node, index, parent) => {
      if (node.lang !== "mermaid") return;
      const svg = diagramFile(node.value);
      if (!existsSync(svg)) throw new Error(`${source} has a diagram with no rendered SVG. Run npm run diagrams in docs-site.`);
      parent.children[index] = { type: "html", value: figure(readFileSync(svg, "utf8")) };
    });
    tabs(tree);
    anchors(tree);
    levels(tree);
    generatedTables(tree, source);
    const lead = tree.children[0];
    // The lead says what the page is for, so search weighs its words above the body's.
    if (lead?.type === "paragraph") lead.data = { ...lead.data, hProperties: { className: ["sa-lead"], dataPagefindWeight: "6" } };
  };
}

const textOf = (node) => (node.type === "text" ? node.value : (node.children ?? []).map(textOf).join(""));

export function rehypeShipped() {
  return (tree) => {
    const sections = [];
    visit(tree, "element", (node) => {
      if (node.tagName === "h2") sections.push(textOf(node).trim());
      if (node.tagName === "h2" || node.tagName === "h3") node.properties.dataPagefindWeight = "10";
    });
    // Pagefind reads `key:value` pairs split at commas, so a heading's own commas and colons become spaces.
    const first = tree.children.find((n) => n.type === "element");
    if (first && sections.length) first.properties.dataPagefindMeta = `sections:${sections.map((s) => s.replace(/[,:]/g, " ")).join(". ")}`;
    visit(tree, "element", (node, index, parent) => {
      if (node.tagName === "code" && ["td", "th", "a"].includes(parent?.tagName) && /^\S{28,}$/.test(textOf(node))) {
        node.properties.className = [...(node.properties.className ?? []), "sa-long"];
      }
      if (node.tagName !== "table" || parent?.properties?.className?.includes("sa-table")) return;
      parent.children[index] = { type: "element", tagName: "div", properties: { className: ["sa-table"] }, children: [node] };
    });
  };
}
