/**
 * The header and footer every desk page shares: the app renders these links with its own components, and the
 * server-rendered record pages can use `headerHtml` and `footerHtml` with `CHROME_CSS`, so a reader moving between
 * the two sees one site.
 */
export interface NavLink {
  key: string;
  label: string;
  href: string;
}

export const PRODUCT_NAV: readonly NavLink[] = [
  { key: "hire", label: "Hire an agent", href: "/" },
  { key: "run", label: "Commission a run", href: "/hire/run" },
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

/** The Shipped mark (shipped.bond's drawing): seven sheared bands in fine lines and a solid S, in a 32-unit box. */
export const MARK = {
  frame: "M12.370 2.363L26.388 2.363L22.181 10.013L30.423 10.013L19.630 29.637L5.612 29.637L9.819 21.987L1.577 21.987ZM12.666 2.863L25.543 2.863L21.335 10.513L29.577 10.513L19.334 29.137L6.457 29.137L10.665 21.487L2.423 21.487Z",
  s: "M13.303 6.188L24.285 6.188L21.906 10.513L15.616 10.513L13.787 13.838L25.283 13.838L18.697 25.812L7.715 25.812L10.094 21.487L16.384 21.487L18.213 18.162L6.717 18.162Z",
  lines: [
    "M10.552 6.188L13.588 6.188L13.313 6.688L10.277 6.688Z",
    "M8.448 10.013L11.485 10.013L11.210 10.513L8.173 10.513Z",
    "M6.345 13.838L9.381 13.838L9.106 14.338L6.070 14.338Z",
    "M24.997 13.838L28.034 13.838L27.759 14.338L24.722 14.338Z",
    "M4.241 17.662L7.278 17.662L7.003 18.162L3.966 18.162Z",
    "M22.894 17.662L25.930 17.662L25.655 18.162L22.619 18.162Z",
    "M20.790 21.487L23.827 21.487L23.552 21.987L20.515 21.987Z",
    "M18.687 25.312L21.723 25.312L21.448 25.812L18.412 25.812Z",
  ],
} as const;

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const markSvg = (size = 24) =>
  `<svg class="sa-mark" width="${size}" height="${size}" viewBox="0 0 32 32" aria-hidden="true" focusable="false"><path d="${MARK.frame}" class="sa-mark-line" fill-rule="evenodd"/>${MARK.lines.map((d) => `<path d="${d}" class="sa-mark-line"/>`).join("")}<path d="${MARK.s}" class="sa-mark-s"/></svg>`;

const link = (l: NavLink, active?: string) => `<a class="sa-nav-link" href="${escape(l.href)}"${l.key === active ? ' aria-current="page"' : ""}>${escape(l.label)}</a>`;

/** The header, for a page the server renders. `active` is a key from the nav lists. */
export function headerHtml(active?: string) {
  return `<header class="sa-header"><div class="sa-bar"><a class="sa-lockup" href="/" aria-label="${SITE.name}, start">${markSvg(26)}<span class="sa-word">Shipped</span><span class="sa-sub">Agents</span></a><nav class="sa-nav" aria-label="Main">${PRODUCT_NAV.map((l) => link(l, active)).join("")}<span class="sa-nav-gap" aria-hidden="true"></span>${RECORD_NAV.map((l) => link(l, active)).join("")}</nav><a class="sa-work" href="${WORK_LINK.href}">${WORK_LINK.label}</a></div></header>`;
}

export function footerHtml() {
  return `<footer class="sa-footer"><div class="sa-footer-row"><a class="sa-lockup" href="/" aria-label="${SITE.name}, start">${markSvg(20)}<span class="sa-word">Shipped</span><span class="sa-sub">Agents</span></a><nav aria-label="Footer">${FOOTER_NAV.map((l) => link(l)).join("")}<a class="sa-nav-link" href="${SITE.home}">shippedagents.com</a></nav></div></footer>`;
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
