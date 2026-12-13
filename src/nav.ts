/**
 * The links every desk page carries, in the web app and on the pages the server renders, so a reader moving between
 * the two finds the same ones.
 */
export interface NavLink {
  key: string;
  label: string;
  href: string;
}

export const PRODUCT_NAV: readonly NavLink[] = [
  { key: "hire", label: "Hire an agent", href: "/" },
  { key: "team", label: "Team hire", href: "/seats" },
  { key: "run", label: "Commission a run", href: "/hire#product=run" },
  { key: "list", label: "List your product", href: "/list" },
];

export const RECORD_NAV: readonly NavLink[] = [
  { key: "agents", label: "Agents", href: "/agents" },
  { key: "catalog", label: "Catalog", href: "/catalog" },
  { key: "numbers", label: "Numbers", href: "/numbers" },
];

export const WORK_LINK: NavLink = { key: "work", label: "Your work", href: "/work" };

/** On a page the server renders, where no wallet runs: it opens the web app with its wallet picker. */
export const CONNECT_LINK: NavLink = { key: "connect", label: "Connect wallet", href: "/work#connect" };

export const FOOTER_NAV: readonly NavLink[] = [
  { key: "agents", label: "Agents on the record", href: "/agents" },
  { key: "catalog", label: "Catalog", href: "/catalog" },
  { key: "numbers", label: "Numbers", href: "/numbers" },
  { key: "api", label: "API", href: "/openapi.json" },
  { key: "llms", label: "For agents", href: "/llms.txt" },
];

export const SITE = { name: "Shipped Agents", home: "https://shippedagents.com" };
