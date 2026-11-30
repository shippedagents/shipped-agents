// Every page of the app, one table for the browser's router and the desk's mount: the desk answers exactly these paths
// with the app, so an API path or a record page is never shadowed by it.

export type Product = "job" | "run" | "seat";

export const SEAT_TABS = ["messages", "skills", "secrets", "contacts", "schedules", "billing", "notes", "settings"] as const;
export type SeatTab = (typeof SEAT_TABS)[number];

export type Route =
  | { page: "start" }
  | { page: "console"; renew: string | null; fragment: string }
  | { page: "hire"; product: Product; renew: string | null }
  | { page: "quote"; quoteId: string }
  | { page: "task"; taskId: string }
  | { page: "report"; taskId: string }
  | { page: "work" }
  | { page: "seats" }
  | { page: "seat"; agentId: string; tab: SeatTab }
  | { page: "list" }
  | { page: "submission"; submissionId: string }
  | { page: "missing"; path: string };

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const AGENT = "[0-9]{1,20}";

/** Hono patterns for the desk's mount, in the same order as `match`. */
export const APP_PATHS = [
  "/",
  "/hire",
  "/hire/:product{job|run|seat}",
  `/quotes/:id{${UUID}}`,
  `/tasks/:id{${UUID}}`,
  `/tasks/:id{${UUID}}/report`,
  "/work",
  "/seats",
  `/seats/:id{${AGENT}}`,
  `/seats/:id{${AGENT}}/:tab{${SEAT_TABS.join("|")}}`,
  "/list",
  `/list/:id{${UUID}}`,
] as const;

const exact = (pattern: string) => new RegExp(`^${pattern}$`);
const renewOf = (q: URLSearchParams) => (/^\d{1,20}$/.test(q.get("renew") ?? "") ? q.get("renew") : null);
const TABLE: [RegExp, (m: RegExpMatchArray, query: URLSearchParams, fragment: string) => Route][] = [
  [exact("/"), () => ({ page: "start" })],
  [exact("/hire"), (_m, q, fragment) => ({ page: "console", renew: renewOf(q), fragment })],
  [exact("/hire/(job|run|seat)"), (m, q) => ({ page: "hire", product: m[1] as Product, renew: m[1] === "seat" ? renewOf(q) : null })],
  [exact(`/quotes/(${UUID})`), (m) => ({ page: "quote", quoteId: m[1]!.toLowerCase() })],
  [exact(`/tasks/(${UUID})`), (m) => ({ page: "task", taskId: m[1]!.toLowerCase() })],
  [exact(`/tasks/(${UUID})/report`), (m) => ({ page: "report", taskId: m[1]!.toLowerCase() })],
  [exact("/work"), () => ({ page: "work" })],
  [exact("/seats"), () => ({ page: "seats" })],
  [exact(`/seats/(${AGENT})(?:/(${SEAT_TABS.join("|")}))?`), (m) => ({ page: "seat", agentId: m[1]!, tab: (m[2] as SeatTab | undefined) ?? "messages" })],
  [exact("/list"), () => ({ page: "list" })],
  [exact(`/list/(${UUID})`), (m) => ({ page: "submission", submissionId: m[1]!.toLowerCase() })],
];

export function match(path: string, search = "", hash = ""): Route {
  const clean = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const query = new URLSearchParams(search);
  for (const [pattern, build] of TABLE) {
    const m = clean.match(pattern);
    if (m) return build(m, query, hash.replace(/^#/, ""));
  }
  return { page: "missing", path };
}

export const href = {
  start: () => "/",
  /** The hiring console, opened on a product, or on a seat's renewal. */
  console: ({ product, renew }: { product?: Product; renew?: string } = {}) => (renew ? `/hire?renew=${renew}` : product ? `/hire#product=${product}` : "/hire"),
  hire: (product: Product, renew?: string) => `/hire/${product}${renew ? `?renew=${renew}` : ""}`,
  quote: (quoteId: string) => `/quotes/${quoteId}`,
  task: (taskId: string) => `/tasks/${taskId}`,
  report: (taskId: string) => `/tasks/${taskId}/report`,
  work: () => "/work",
  seats: () => "/seats",
  seat: (agentId: string, tab: SeatTab = "messages") => (tab === "messages" ? `/seats/${agentId}` : `/seats/${agentId}/${tab}`),
  list: () => "/list",
  submission: (id: string) => `/list/${id}`,
  /** Record pages the desk renders itself. */
  agent: (agentId: string) => `/agents/${agentId}`,
  agents: () => "/agents",
  catalog: () => "/catalog",
  listing: (productId: string) => `/catalog/${encodeURIComponent(productId)}`,
  numbers: () => "/numbers",
};

/** True for a path this app renders, so a click on it is handled without a page load. */
export const isAppPath = (path: string) => match(path).page !== "missing";
