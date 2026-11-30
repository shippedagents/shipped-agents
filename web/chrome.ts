/**
 * The header and footer every desk page shares: the app renders these links with its own components, and the
 * server-rendered record pages can use `headerHtml` and `footerHtml` with `CHROME_CSS`, so a reader moving between
 * the two sees one site.
 */
import { markSvg } from "../src/mark.ts";

export interface NavLink {
  key: string;
  label: string;
  href: string;
}

export const PRODUCT_NAV: readonly NavLink[] = [
  { key: "hire", label: "Hire an agent", href: "/" },
  { key: "run", label: "Commission a run", href: "/hire#product=run" },
  { key: "list", label: "List your product", href: "/list" },
];

export const RECORD_NAV: readonly NavLink[] = [
  { key: "agents", label: "Agents", href: "/agents" },
  { key: "catalog", label: "Catalog", href: "/catalog" },
  { key: "numbers", label: "Numbers", href: "/numbers" },
];

export const WORK_LINK: NavLink = { key: "work", label: "Your work", href: "/work" };

export const FOOTER_NAV: readonly NavLink[] = [
  { key: "agents", label: "Agents on the record", href: "/agents" },
  { key: "catalog", label: "Catalog", href: "/catalog" },
  { key: "numbers", label: "Numbers", href: "/numbers" },
  { key: "api", label: "API", href: "/openapi.json" },
  { key: "llms", label: "For agents", href: "/llms.txt" },
];

export const SITE = { name: "Shipped Agents", home: "https://shippedagents.com" };

export { MARK, markSvg } from "../src/mark.ts";

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const link = (l: NavLink, active?: string) => `<a class="sa-nav-link" href="${escape(l.href)}"${l.key === active ? ' aria-current="page"' : ""}>${escape(l.label)}</a>`;

/** The header, for a page the server renders. `active` is a key from the nav lists. */
export function headerHtml(active?: string) {
  return `<header class="sa-header"><div class="sa-bar"><a class="sa-lockup" href="/" aria-label="${SITE.name}, home">${markSvg(26)}<span class="sa-word">Shipped</span><span class="sa-sub">Agents</span></a><nav class="sa-nav" aria-label="Main">${PRODUCT_NAV.map((l) => link(l, active)).join("")}<span class="sa-nav-gap" aria-hidden="true"></span>${RECORD_NAV.map((l) => link(l, active)).join("")}</nav><a class="sa-work" href="${WORK_LINK.href}">${WORK_LINK.label}</a></div></header>`;
}

export function footerHtml() {
  return `<footer class="sa-footer"><div class="sa-footer-row"><a class="sa-lockup" href="/" aria-label="${SITE.name}, home">${markSvg(20)}<span class="sa-word">Shipped</span><span class="sa-sub">Agents</span></a><nav aria-label="Footer">${FOOTER_NAV.map((l) => link(l)).join("")}<a class="sa-nav-link" href="${SITE.home}">shippedagents.com</a></nav></div></footer>`;
}

/** The styles `headerHtml` and `footerHtml` need on a page without the app's stylesheet. */
export const CHROME_CSS = `
.sa-header{border-bottom:1px solid rgba(237,235,230,.32);background:#050506}
.sa-bar,.sa-footer-row{max-width:1180px;margin:0 auto;padding:12px 20px;display:flex;flex-wrap:wrap;align-items:center;gap:10px 22px}
.sa-lockup{display:inline-flex;align-items:center;gap:9px;color:#edebe6;text-decoration:none}
.sa-word{font-family:Newsreader,Georgia,serif;font-weight:300;font-size:21px;letter-spacing:-.02em}
.sa-sub{font-family:"Geist Mono",ui-monospace,Menlo,monospace;font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#a9a7a1}
.sa-mark-line{fill:#edebe6}.sa-mark-s{fill:#daba91}
.sa-nav,.sa-footer nav{display:flex;flex-wrap:wrap;gap:6px 18px;font-size:14px}
.sa-nav-link,.sa-work{color:#a9a7a1;text-decoration:none}
.sa-nav-link:hover,.sa-work:hover{color:#edebe6;text-decoration:underline;text-underline-offset:3px}
.sa-nav-link[aria-current=page]{color:#edebe6;text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:5px}
.sa-nav-gap{width:1px;align-self:stretch;background:rgba(237,235,230,.32)}
.sa-work{margin-left:auto;font-size:14px;font-weight:500;color:#edebe6}
.sa-footer{border-top:1px solid rgba(237,235,230,.32);margin-top:64px;color:#a9a7a1}
`;
